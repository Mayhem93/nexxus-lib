import { NexxusApiBaseRoute } from '../BaseRoute';
import {
  RequiredHeadersMiddleware,
  AppExistsMiddleware,
  AuthMiddleware,
  RequiresDeviceMiddleware
} from '../middlewares';
import {
  type NexxusApiRequest,
  type NexxusApiResponse,
  NexxusApi,
} from '../Api';
import {
  InvalidParametersException,
  NotFoundException,
  DeviceNotConnectedException
} from '../Exceptions';
import { NexxusApiModelParams } from '../ModelParams';
import { NexxusApiAcl } from '../Acl';
import { NexxusApiRateLimit } from '../RateLimit';
import { NexxusApiRequestOrigin } from '../RequestOrigin';

import { NexxusFilterQueryType, type NexxusApplication } from '@mayhem93/nexxus-core-lib';
import {
  RedisKeyNotFoundException,
  NexxusRedisSubscription,
  NexxusDevice,
  RedisDeviceNotConnectedException
} from '@mayhem93/nexxus-redis';

import type { Router, RequestHandler } from 'express';

type SubscribeRequestBody = {
  model: string;
  userId?: string;
  id?: string;
  filter?: NexxusFilterQueryType;
  limit?: number;
  offset?: number;
};

type UnsubscribeRequestBody = Omit<SubscribeRequestBody, 'limit' | 'offset'>;

interface SubscribeRequest extends NexxusApiRequest {
  body: SubscribeRequestBody;
}

interface UnsubscribeRequest extends NexxusApiRequest {
  body: UnsubscribeRequestBody;
}

export default class SubscriptionRoute extends NexxusApiBaseRoute {
  /** What a subscription to a transient model can't send. */
  private static readonly TRANSIENT_REFUSED_PARAMS = [ 'id', 'limit', 'offset' ] as const;

  constructor(appRouter: Router) {
    super('/subscription', appRouter);
  }

  protected registerRoutes(): void {
    this.router.use(
      RequiredHeadersMiddleware('nxx-app-id') as RequestHandler,
      AppExistsMiddleware() as RequestHandler,
      AuthMiddleware as RequestHandler,
      // Subscriptions belong to one connection of the calling device, which the
      // token identifies.
      RequiresDeviceMiddleware as RequestHandler,
      RequiredHeadersMiddleware('nxx-connection-id') as RequestHandler
    );

    // ACL enforcement for subscribe/unsubscribe is wired inside the handlers
    // (step 3) so it can inject the row constraint into the subscription.
    this.router.post('/', NexxusApiRateLimit.limiter('POST /subscription'), this.subscribe.bind(this) as RequestHandler);
    this.router.delete('/', NexxusApiRateLimit.limiter('DELETE /subscription'), this.unsubscribe.bind(this) as RequestHandler);
  }

  private async subscribe(req: SubscribeRequest, res: NexxusApiResponse): Promise<void> {
    // Non-null: RequiresDeviceMiddleware, and RequiredHeadersMiddleware for
    // `nxx-connection-id`, are wired on this router.
    const deviceId = req.deviceId!;
    const connectionId = NexxusApiRequestOrigin.connectionId(req)!;

    const validated = NexxusApiModelParams.validate(req, req.body, req.body.model);
    const { appId, app, model, id, userId, filter } = validated;

    if (!app.isSubscribable(model)) {
      throw new InvalidParametersException(
        `Model "${model}" is not subscribable — use the search endpoint (POST /model/${model}/search) instead`
      );
    }

    // A transient model's records aren't stored, so there's no first page. Its
    // records get their ids when they're created, and never change after.
    const transient = app.isTransient(model);

    if (transient) {
      SubscriptionRoute.checkTransientParams(model, req.body);
    }

    const aclConstraint = NexxusApiAcl.authorize(app, req, 'subscribe', model);
    // Fold the row constraint into the stored subscription so the transport
    // manager (ACL-agnostic) only ever matches rows this principal may read.
    const effectiveFilter = aclConstraint ? NexxusApiAcl.subscriptionFilter(app, model, req.body.filter, aclConstraint) : filter;

    const page = transient ? null : SubscriptionRoute.firstPage(app, req.body);

    const sub = new NexxusRedisSubscription({
      appId,
      model,
      modelId: id,
      userId,
      filter: effectiveFilter,
    });

    try {
      await NexxusDevice.addSubscription(deviceId, connectionId, sub);
    } catch (e) {
      if (e instanceof RedisKeyNotFoundException) {
        throw new NotFoundException(`Device with id "${deviceId}" not found`);
      } else if (e instanceof RedisDeviceNotConnectedException) {
        throw new DeviceNotConnectedException(`Connection "${connectionId}" of device "${deviceId}" is not open`);
      }

      throw e;
    }

    if (page === null) {
      res.status(200).send({ data: { channel: sub.getKey() } });

      return;
    }

    // Atomic subscribe + return initial data. `forceRefresh` matches the
    // previous getOnly=false behavior — we've just recorded a subscription
    // and want the initial page to be consistent with any in-flight writes.
    const databaseFilter = NexxusApiModelParams.toDatabaseFilter(validated, req.body.filter, aclConstraint ?? undefined);

    const results = (await NexxusApi.database.searchItems({
      appId,
      type: model,
      filter: databaseFilter,
      limit: page.limit,
      offset: page.offset,
      databaseSpecific: {
        forceRefresh: true,
      },
    })).map(item => item.getData());

    res.status(200).send({ data: { channel: sub.getKey(), items: results } });
  }

  private async unsubscribe(req: UnsubscribeRequest, res: NexxusApiResponse): Promise<void> {
    // Non-null: RequiresDeviceMiddleware, and RequiredHeadersMiddleware for
    // `nxx-connection-id`, are wired on this router.
    const deviceId = req.deviceId!;
    const connectionId = NexxusApiRequestOrigin.connectionId(req)!;

    const validated = NexxusApiModelParams.validate(req, req.body, req.body.model);
    const { appId, app, model, id, userId, filter } = validated;

    if (!app.isSubscribable(model)) {
      throw new InvalidParametersException(
        `Model "${model}" is not subscribable — nothing to unsubscribe from`
      );
    }

    // Reconstruct the SAME effective filter subscribe stored (client filter AND
    // ACL constraint) — the channel key is derived from it, so we must fold the
    // constraint in the same way to find the record. Gated by the same
    // `subscribe` permission the subscription required.
    const aclConstraint = NexxusApiAcl.authorize(app, req, 'subscribe', model);
    const effectiveFilter = aclConstraint ? NexxusApiAcl.subscriptionFilter(app, model, req.body.filter, aclConstraint) : filter;

    // Rebuild the same descriptor the SDK used at subscribe time — the resulting
    // Redis key is derived deterministically from these fields, so matching
    // inputs find the same subscription record.
    const sub = new NexxusRedisSubscription({
      appId,
      model,
      modelId: id,
      userId,
      filter: effectiveFilter,
    });

    let removed: boolean;

    try {
      removed = await NexxusDevice.removeSubscription(deviceId, connectionId, sub);
    } catch (e) {
      if (e instanceof RedisKeyNotFoundException) {
        throw new NotFoundException(`Device with id "${deviceId}" not found`);
      } else if (e instanceof RedisDeviceNotConnectedException) {
        throw new DeviceNotConnectedException(`Connection "${connectionId}" of device "${deviceId}" is not open`);
      }

      throw e;
    }

    if (!removed) {
      throw new NotFoundException(`Subscription "${sub.getKey()}" not found on connection "${connectionId}"`);
    }

    res.status(200).json({ data: { channel: sub.getKey() } });
  }

  /**
   * Throws `InvalidParametersException` when a subscription to a transient
   * model sends `id`, `limit` or `offset`, naming each one it sent.
   */
  private static checkTransientParams(model: string, body: SubscribeRequestBody): void {
    const sent = SubscriptionRoute.TRANSIENT_REFUSED_PARAMS.filter(param => body[param] !== undefined);

    if (sent.length > 0) {
      throw new InvalidParametersException(`Parameter(s) "${sent.join('", "')}" can't be used on transient model "${model}"`);
    }
  }

  /**
   * Where a stored model's first page starts, and how many records it holds:
   * `offset`, `0` by default, and `limit`, the application's `defaultLimit` by
   * default and at most its `maxLimit`. Throws `InvalidParametersException` for
   * one out of range.
   */
  private static firstPage(app: NexxusApplication, body: SubscribeRequestBody): { limit: number; offset: number } {
    let limit = body.limit;

    if (limit !== undefined && (typeof limit !== 'number' || limit <= 0)) {
      throw new InvalidParametersException('Invalid limit parameter');
    }

    limit = limit ?? app.getData().defaultLimit;

    if (limit! > app.getData().maxLimit!) {
      throw new InvalidParametersException(`Limit parameter exceeds maximum allowed value (${app.getData().maxLimit})`);
    }

    let offset = body.offset;

    if (offset === undefined) {
      offset = 0;
    } else if (typeof offset !== 'number' || offset < 0) {
      throw new InvalidParametersException('Invalid offset parameter');
    }

    return { limit: limit!, offset };
  }
}
