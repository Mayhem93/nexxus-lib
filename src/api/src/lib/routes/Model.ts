import { InvalidParametersException, ModelNotFoundException } from '../Exceptions';
import { NexxusApiBaseRoute } from '../BaseRoute';
import { type NexxusApiRequest, type NexxusApiResponse, NexxusApi } from '../Api';
import { RequiredHeadersMiddleware, AppExistsMiddleware, AuthMiddleware } from '../middlewares';
import { NexxusApiModelParams } from '../ModelParams';
import { NexxusApiAcl } from '../Acl';
import { NexxusApiRateLimit } from '../RateLimit';
import { NexxusApiRequestOrigin } from '../RequestOrigin';
import { NexxusApiBatch } from '../Batch';
import {
  NexxusAppModel,
  NexxusJsonPatch,
  type INexxusAppModel,
  type NexxusAclAction,
  type NexxusApplication,
  type NexxusJsonPatchConstructor,
  type NexxusJsonPatchMetadata,
  type NexxusJsonPatchOperation,
  InvalidJsonPatchException,
  InvalidSchemaDataException,
  NEXXUS_RESERVED_FIELD_NAMES,
  NexxusFilterQueryType
} from '@mayhem93/nexxus-core-lib';

import type { Router, RequestHandler } from 'express';

type SearchModelRequestBody = {
  id?: string;
  userId?: string;
  filter?: NexxusFilterQueryType;
  limit?: number;
  offset?: number;
};

interface SearchModelRequest extends NexxusApiRequest {
  body: SearchModelRequestBody;
  params: {
    type: string;
  };
}

interface GetModelRequest extends NexxusApiRequest {
  params: {
    id: string;
  };
  query: {
    type?: string;
  }
}

/** The records to create, of any of the application's models. */
interface CreateAppModelRequest extends NexxusApiRequest {
  body: {
    items: Array<INexxusAppModel>;
  };
}

/** A record to update, and the patches to apply to it, in order. */
type UpdateAppModelItem = {
  id: string;
  type: string;
  patches: Array<NexxusJsonPatchOperation>;
};

interface UpdateAppModelRequest extends NexxusApiRequest {
  body: {
    items: Array<UpdateAppModelItem>;
  };
}

/** A record to delete. */
type DeleteAppModelItem = {
  id: string;
  type: string;
};

interface DeleteAppModelRequest extends NexxusApiRequest {
  body: {
    items: Array<DeleteAppModelItem>;
  };
}

/** A stored record an update or a delete names. */
type AppModelTarget = {
  id: string;
  type: string;
};

type CountModelRequestBody = {
  type: string;
  userId?: string;
  filter?: NexxusFilterQueryType;
}

interface CountModelRequest extends NexxusApiRequest {
  body: CountModelRequestBody;
}

export default class ModelRoute extends NexxusApiBaseRoute {
  constructor(appRouter: Router) {
    super('/model', appRouter);
  }

  protected registerRoutes(): void {
    this.router.use(RequiredHeadersMiddleware('nxx-app-id') as RequestHandler);
    this.router.use(AppExistsMiddleware() as RequestHandler);
    this.router.use(AuthMiddleware as RequestHandler);

    this.router.post('/',
      NexxusApiRateLimit.limiter('POST /model'),
      this.createModel.bind(this) as RequestHandler
    );
    this.router.put('/',
      NexxusApiRateLimit.limiter('PUT /model'),
      this.updateModel.bind(this) as RequestHandler<any, any, UpdateAppModelRequest['body']>
    );
    this.router.delete('/',
      NexxusApiRateLimit.limiter('DELETE /model'),
      this.deleteModel.bind(this) as RequestHandler<any, any, DeleteAppModelRequest['body']>
    );
    this.router.get('/:id',
      NexxusApiRateLimit.limiter('GET /model/{id}'),
      this.getModel.bind(this) as RequestHandler<GetModelRequest['params'], any, any, GetModelRequest['query']>
    );
    this.router.post('/count',
      NexxusApiRateLimit.limiter('POST /model/count'),
      this.countModel.bind(this) as RequestHandler<any, any, CountModelRequestBody>
    );
    this.router.post('/:type/search',
      NexxusApiRateLimit.limiter('POST /model/{type}/search'),
      this.searchModel.bind(this) as RequestHandler<SearchModelRequest['params'], any, SearchModelRequest['body']>
    );
  }

  /**
   * Traditional search — no subscription side-effect. Model type comes
   * from the URL param; filter / pagination / id / userId from the body.
   * Shared validation with subscribe/unsubscribe lives in
   * `NexxusApiModelParams.validate`.
   */
  private async searchModel(req: SearchModelRequest, res: NexxusApiResponse): Promise<void> {
    const validated = NexxusApiModelParams.validate(req, req.body, req.params.type);
    const { appId, app, model } = validated;

    ModelRoute.checkReadable(app, model);

    const aclConstraint = NexxusApiAcl.authorize(app, req, 'search', model);

    // Pagination — kept inline because only this route uses it.
    let limit = req.body.limit;

    if (limit !== undefined && (typeof limit !== 'number' || limit <= 0)) {
      throw new InvalidParametersException('Invalid limit parameter');
    }

    limit = limit ?? app.getData().defaultLimit;

    if (limit! > app.getData().maxLimit!) {
      throw new InvalidParametersException(`Limit parameter exceeds maximum allowed value (${app.getData().maxLimit})`);
    }

    let offset = req.body.offset;

    if (offset === undefined) {
      offset = 0;
    } else if (typeof offset !== 'number' || offset < 0) {
      throw new InvalidParametersException('Invalid offset parameter');
    }

    const databaseFilter = NexxusApiModelParams.toDatabaseFilter(validated, req.body.filter, aclConstraint ?? undefined);

    const results = (await NexxusApi.database.searchItems({
      appId,
      type: model,
      filter: databaseFilter,
      limit,
      offset,
    })).map(item => item.getData());

    res.status(200).send({ data: { items: results } });
  }

  private async getModel(req: GetModelRequest, res: NexxusApiResponse): Promise<void> {
    const appId = req.headers['nxx-app-id'] as string;
    const app = NexxusApi.getStoredApp(appId)!;

    if (!req.query.type) {
      throw new InvalidParametersException('Query parameter "type" is required');
    }

    const type = ModelRoute.modelType(app, appId, req.query.type);

    ModelRoute.checkReadable(app, type);

    const aclConstraint = NexxusApiAcl.authorize(app, req, 'get', type);

    const item = (await NexxusApi.database.getItems({
      ids: [ req.params.id ],
      type,
      appId: appId
    })).get(req.params.id);

    if (!item) {
      throw new ModelNotFoundException(`Model instance with ID "${req.params.id}" not found`);
    }

    NexxusApiAcl.enforceRowConstraint(app, req, 'get', type, aclConstraint, item.getData() as Record<string, unknown>);

    res.status(200).send({ data: item.getData() });
  }

  /**
   * Create the request's `items`, of any of the application's models, with one
   * message: to the writer, or for transient models to the transport manager.
   */
  private async createModel(req: CreateAppModelRequest, res: NexxusApiResponse): Promise<void> {
    const appId = req.headers['nxx-app-id'] as string;
    const app = NexxusApi.getStoredApp(appId)!;
    const origin = NexxusApiRequestOrigin.create(req);
    const items = NexxusApiBatch.list(req.body.items, 'items');

    NexxusApiBatch.checkSize(items.length, 'items');

    const transient = items.map((item, i) => NexxusApiBatch.at(`items[${i}]`, () =>
      app.isTransient(ModelRoute.modelType(app, appId, item.type))
    ));

    if (transient.some(isTransient => isTransient !== transient[0])) {
      throw new InvalidParametersException('Transient and stored models can\'t be created in the same request');
    }

    const records = items.map((item, i) => NexxusApiBatch.at(`items[${i}]`, () =>
      ModelRoute.newRecord(app, appId, req, item as INexxusAppModel)
    ));

    // Transient models bypass the writer entirely — their records are
    // notification-shaped, existing only long enough to fan out to
    // subscribers. Publishing directly to transport-manager saves the
    // DB write and the writer's re-validate hop. Either queue takes the
    // records the same way, in the request's order.
    await NexxusApi.messageQueue.publishMessage(transient[0] ? 'transport-manager' : 'writer', {
      event: 'model_created',
      data: records,
      origin: origin.toString(),
    });

    res.status(202).send({ message: 'Model created successfully!', requestId: origin.requestId });
  }

  /**
   * Update the request's `items`, with one message to the writer. Each item
   * names a stored record and the patches to apply to it, in order, as one
   * write.
   */
  private async updateModel(req: UpdateAppModelRequest, res: NexxusApiResponse): Promise<void> {
    const appId = req.headers['nxx-app-id'] as string;
    const app = NexxusApi.getStoredApp(appId)!;
    const origin = NexxusApiRequestOrigin.create(req);
    const items = NexxusApiBatch.list(req.body.items, 'items');

    const targets = items.map((item, i) => NexxusApiBatch.at(`items[${i}]`, () => ({
      id: ModelRoute.modelId(item.id),
      type: ModelRoute.storedModelType(app, appId, item.type, 'updated'),
      patches: NexxusApiBatch.list(item.patches, 'patches'),
    })));

    NexxusApiBatch.checkSize(targets.reduce((count, target) => count + target.patches.length, 0), 'patches');
    NexxusApiBatch.checkDistinctIds(targets);

    const constraints = targets.map((target, i) => NexxusApiBatch.at(`items[${i}]`, () =>
      NexxusApiAcl.authorize(app, req, 'update', target.type)
    ));

    const records = targets.map(({ id, type, patches }, i) => ({
      id,
      type,
      appId,
      patches: patches.map((patch, j) => NexxusApiBatch.at(`items[${i}].patches[${j}]`, () =>
        ModelRoute.validPatch(app, { appId, id, type }, patch)
      )),
    }));

    await ModelRoute.enforceRowConstraints(app, appId, req, 'update', targets, constraints);

    // No `userId`: the Writer stamps each record's stored owner on its event,
    // which isn't necessarily the user sending these patches.
    await NexxusApi.messageQueue.publishMessage('writer', {
      event: 'model_updated',
      data: records,
      origin: origin.toString()
    });

    res.status(202).send({ message: 'Model updated successfully!', requestId: origin.requestId });
  }

  /** Delete the request's `items`, each naming a stored record, with one message to the writer. */
  private async deleteModel(req: DeleteAppModelRequest, res: NexxusApiResponse): Promise<void> {
    const appId = req.headers['nxx-app-id'] as string;
    const app = NexxusApi.getStoredApp(appId)!;
    const origin = NexxusApiRequestOrigin.create(req);
    const items = NexxusApiBatch.list(req.body.items, 'items');

    NexxusApiBatch.checkSize(items.length, 'items');

    const targets: Array<AppModelTarget> = items.map((item, i) => NexxusApiBatch.at(`items[${i}]`, () => ({
      id: ModelRoute.modelId(item.id),
      type: ModelRoute.storedModelType(app, appId, item.type, 'deleted'),
    })));

    NexxusApiBatch.checkDistinctIds(targets);

    const constraints = targets.map((target, i) => NexxusApiBatch.at(`items[${i}]`, () =>
      NexxusApiAcl.authorize(app, req, 'delete', target.type)
    ));

    await ModelRoute.enforceRowConstraints(app, appId, req, 'delete', targets, constraints);

    // No `userId`, for the same reason as an update.
    await NexxusApi.messageQueue.publishMessage('writer', {
      event: 'model_deleted',
      data: targets.map(({ id, type }) => ({ id, type, appId })),
      origin: origin.toString()
    });

    res.status(202).send({ message: 'Model deleted successfully!', requestId: origin.requestId });
  }

  /**
   * Count matching objects.
   *
   * Shares its request validation with search, subscribe and unsubscribe
   * rather than re-implementing it — which is what this route used to do, and
   * why it validated LESS than the others: it never checked that `userId` is
   * only usable on an application with authentication, and it built its filter
   * through a second, near-identical code path.
   */
  private async countModel(req: CountModelRequest, res: NexxusApiResponse): Promise<void> {
    // Count's parameters are `userId` and `filter`; they're forwarded by name
    // rather than handing over the whole body, so nothing a client invents can
    // reach the shared validator.
    const params = { userId: req.body.userId, filter: req.body.filter };
    const validated = NexxusApiModelParams.validate(req, params, req.body.type);
    const { appId, app, model } = validated;

    ModelRoute.checkReadable(app, model);

    // Gated at the action level only — the row constraint is deliberately NOT
    // folded into the filter, so a restricted role still gets a full count
    // (per the ACL design).
    NexxusApiAcl.authorize(app, req, 'count', model);

    const databaseFilter = NexxusApiModelParams.toDatabaseFilter(validated, req.body.filter);

    const count = await NexxusApi.database.countItems({
      type: model,
      appId,
      filter: databaseFilter
    });

    res.status(200).send({ data: { count } });
  }

  /**
   * `type`, when it names one of the application's models. Throws
   * `ModelNotFoundException` otherwise.
   */
  private static modelType(app: NexxusApplication, appId: string, type: unknown): string {
    if (typeof type !== 'string' || !Object.hasOwn(app.getSchema(), type)) {
      throw new ModelNotFoundException(`Model "${type}" not found in schema for the application "${appId}"`);
    }

    return type;
  }

  /**
   * `type`, when it names one of the application's stored models. Throws
   * `ModelNotFoundException` for a model it doesn't have, and
   * `InvalidParametersException` for a transient one.
   */
  private static storedModelType(app: NexxusApplication, appId: string, type: unknown, action: 'updated' | 'deleted'): string {
    const model = ModelRoute.modelType(app, appId, type);

    if (app.isTransient(model)) {
      throw new InvalidParametersException(`Model "${model}" is transient (create-only) and cannot be ${action}`);
    }

    return model;
  }

  /**
   * Throws `InvalidParametersException` when `model` is transient: its records
   * aren't stored, so there's nothing to read, search or count.
   */
  private static checkReadable(app: NexxusApplication, model: string): void {
    if (app.isTransient(model)) {
      throw new InvalidParametersException(
        `Model "${model}" is transient and isn't stored — subscribe to it (POST /subscription) instead`
      );
    }
  }

  /** `id`, when it's a non-empty string. Throws `InvalidParametersException` otherwise. */
  private static modelId(id: unknown): string {
    if (typeof id !== 'string' || id === '') {
      throw new InvalidParametersException('"id" must be a non-empty string');
    }

    return id;
  }

  /**
   * The record an item of a create makes, checked against its model's schema
   * and the request's ACL grant.
   */
  private static newRecord(app: NexxusApplication, appId: string, req: NexxusApiRequest, item: INexxusAppModel): INexxusAppModel {
    // Nexxus sets its own fields on a new record; of them, a client sends only `type`.
    const managedFields = Object.keys(item).filter(field => field !== 'type' && NEXXUS_RESERVED_FIELD_NAMES.has(field));

    if (managedFields.length > 0) {
      throw new InvalidParametersException(`Field(s) "${managedFields.join('", "')}" are set by Nexxus and can't be sent`);
    }

    const aclConstraint = NexxusApiAcl.authorize(app, req, 'create', item.type);

    let newModel: NexxusAppModel;

    try {
      newModel = new NexxusAppModel({
        ...item,
        appId: appId,
        userId: req.user?.id
      }, app.getSchema());
    } catch (error) {
      if (error instanceof InvalidSchemaDataException) {
        throw new InvalidParametersException(`Invalid model data: ${error.message}`);
      }

      throw error;
    }

    // The created object must itself satisfy the row condition (e.g. a role
    // that may only create objects it owns) — checked against the new data.
    NexxusApiAcl.enforceRowConstraint(app, req, 'create', item.type, aclConstraint, newModel.getData() as Record<string, unknown>);

    return newModel.getData();
  }

  /**
   * A patch of an update, checked against its model's schema, with its values
   * as the schema keeps them (a date as a timestamp).
   */
  private static validPatch(
    app: NexxusApplication,
    metadata: NexxusJsonPatchMetadata,
    patch: Record<string, unknown>
  ): NexxusJsonPatchOperation {
    // A client can't patch a field Nexxus sets. Checked here rather than in
    // NexxusJsonPatch, which Nexxus's own patches go through too (`updatedAt`).
    // Only a path's top-level field counts: a model's nested fields may reuse
    // these names.
    const managedPaths = Array.isArray(patch.path)
      ? patch.path.filter((path): path is string => typeof path === 'string' && NEXXUS_RESERVED_FIELD_NAMES.has(path.split('.')[0]!))
      : [];

    if (managedPaths.length > 0) {
      throw new InvalidParametersException(`Field(s) "${managedPaths.join('", "')}" are set by Nexxus and can't be patched`);
    }

    // Constructed inside the `try`: the constructor rejects a malformed patch (an
    // unknown `op`, `path` and `value` of different lengths), and that is a 400.
    try {
      const jsonPatch = new NexxusJsonPatch({
        op: patch.op,
        path: patch.path,
        value: patch.value,
        metadata
      } as NexxusJsonPatchConstructor);

      jsonPatch.validate(app.getAppModelSchema(metadata.type));

      const { op, path, value } = jsonPatch.get();

      return { op, path, value };
    } catch (error) {
      if (error instanceof InvalidJsonPatchException) {
        throw new InvalidParametersException(`Invalid JSON Patch: ${error.message}`);
      }

      throw error;
    }
  }

  /**
   * Row-check, against the record as stored, each target whose grant has a
   * row constraint (`constraints` holds one per target, in order). The records
   * are read together, through `NexxusApiAcl.loadObjectsAttributes`. A denial
   * names the target's place in the request.
   */
  private static async enforceRowConstraints(
    app: NexxusApplication,
    appId: string,
    req: NexxusApiRequest,
    action: NexxusAclAction,
    targets: Array<AppModelTarget>,
    constraints: Array<NexxusFilterQueryType | null>
  ): Promise<void> {
    const restricted = targets.filter((_target, i) => constraints[i] !== null);

    if (restricted.length === 0) {
      return;
    }

    const attributes = await NexxusApiAcl.loadObjectsAttributes(appId, restricted);

    targets.forEach(({ id, type }, i) => {
      NexxusApiBatch.at(`items[${i}]`, () =>
        NexxusApiAcl.enforceRowConstraint(app, req, action, type, constraints[i] ?? null, attributes.get(id) ?? null)
      );
    });
  }
}
