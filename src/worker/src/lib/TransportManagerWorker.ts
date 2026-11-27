import {
  ConfigCliArgs,
  ConfigEnvVars,
  NexxusQueueName,
  NexxusTransportManagerPayload,
  NexxusTransportManagerModelCreatedPayload,
  NexxusTransportManagerModelUpdatedPayload,
  NexxusTransportManagerModelDeletedPayload,
  NexxusTransportDeviceMessagePayload,
  NexxusTransportModelEventPayload,
  NexxusTransportModelCreatedPayload,
  NexxusTransportModelUpdatedPayload,
  NexxusTransportModelDeletedPayload,
  NexxusTransportRecipient,
  NexxusRequestFailedPayload,
  NexxusRequestFailure,
  NexxusRequestOrigin,
  NexxusBaseQueuePayload,
  NexxusFilterQuery,
  NexxusFilterQueryType,
  INexxusAppModel,
  NexxusModelDef,
} from '@mayhem93/nexxus-core-lib';
import { NexxusQueueMessage, NexxusDeadLetterCause } from '@mayhem93/nexxus-message-queue-lib';
import {
  NexxusBaseSubscriptionChannel,
  NexxusRedisSubscription,
  NexxusDeviceTransportString,
  NexxusDevice
} from '@mayhem93/nexxus-redis';

import {
  NexxusBaseWorker,
  NexxusBaseWorkerEvents,
  NexxusBaseWorkerConfig,
  NexxusBaseWorkerStats,
  NexxusWorkerServices
} from './BaseWorker';
import { NexxusWorkerUnsupportedEventException } from './Exceptions';

import * as path from 'node:path';

export type NexxusTransportManagerWorkerConfig = NexxusBaseWorkerConfig & {
  name: string;
  /** Class name of the logger service (see `NexxusApiConfig.logger`). */
  logger: string;
  /** Class name of the database adapter (see `NexxusApiConfig.database`). */
  database: string;
  /** Class name of the message-queue adapter (see `NexxusApiConfig.message_queue`). */
  message_queue: string;
}

type NexxusTransportManagerWorkerEvents = NexxusBaseWorkerEvents & {
  message: [string];
}

type NexxusTransportManagerWorkerStats = NexxusBaseWorkerStats & {}

/** A model message, as the Writer passes it on, or as the API sends a transient model's records. */
type NexxusModelChangesPayload =
  | NexxusTransportManagerModelCreatedPayload
  | NexxusTransportManagerModelUpdatedPayload
  | NexxusTransportManagerModelDeletedPayload;

/**
 * One change of a message, as the fan-out sees it: the channel it's on, what
 * filtered subscriptions are tested against, and the event its subscribers
 * get, given the channels they matched.
 */
type NexxusFanOutChange = {
  channel: NexxusBaseSubscriptionChannel;
  filterTarget: Partial<INexxusAppModel>;
  event: (channels: string[]) => NexxusTransportModelEventPayload;
};

/** A change a connection gets: its place in the message, and the channels it matched on, sorted. */
type NexxusFanOutMatch = { change: number; channels: string[] };

/**
 * One fan-out message's worth of recipients: every connection that gets
 * exactly the same changes, on the same channels, and therefore shares a
 * single transport payload.
 */
type NexxusFanOutGroup = {
  matches: NexxusFanOutMatch[];
  recipients: NexxusTransportRecipient[];
};

/** One `device_message`, and the transport queue it goes to. */
type NexxusFanOutMessage = {
  transport: string;
  payload: NexxusTransportDeviceMessagePayload;
};

/**
 * What one message's fan-out has read from Redis, kept for the rest of it: the
 * changes of a message share their model type's channel, often an owner's.
 */
type NexxusFanOutLookups = {
  /** The scopes with subscribers, by `appId|model`. */
  activeScopes: Map<string, Promise<Set<string>>>;
  /** A channel's subscribed connections, by channel key, filtered channels included. */
  devices: Map<string, Promise<Set<NexxusDeviceTransportString>>>;
  /** A channel's stored filters, by its channel key. */
  filters: Map<string, Promise<Record<string, NexxusFilterQueryType>>>;
  /** A stored filter compiled, by its filtered channel's key; `null` for one that no longer compiles. */
  compiled: Map<string, NexxusFilterQuery | null>;
};

export class NexxusTransportManagerWorker extends NexxusBaseWorker<
  NexxusTransportManagerWorkerConfig,
  NexxusTransportManagerWorkerEvents,
  NexxusTransportManagerPayload,
  NexxusTransportManagerWorkerStats
> {
  protected nodeRole: string = 'transport-manager';
  protected queueName: NexxusQueueName = 'transport-manager';
  protected static loggerLabel: Readonly<string> = 'NxxTransportManagerWorker';
  protected static cliArgs: ConfigCliArgs = [];
  protected static envVars: ConfigEnvVars = [];
  protected static schemaPath: string = path.join(__dirname, '../../src/schemas/transport-manager-worker.schema.json');

  /** What a client is told when subscribers couldn't be told about its changes. */
  private static readonly NOT_NOTIFIED_MESSAGE = 'Subscribers could not be told about the change.';

  constructor(services: NexxusWorkerServices) {
    super(services);
  }

  protected async processMessage(msg: NexxusQueueMessage<NexxusTransportManagerPayload>): Promise<void> {
    NexxusTransportManagerWorker.logger.debug('Processing message', { payload: msg.payload }, NexxusTransportManagerWorker.loggerLabel);

    const payload = msg.payload;
    const origin = NexxusRequestOrigin.parse(payload.origin);

    switch (payload.event) {
      case 'model_created': {
        await this.handleModelCreated(payload, origin);

        break;
      }

      case 'model_updated': {
        await this.handleModelUpdated(payload, origin);

        break;
      }

      case 'model_deleted': {
        await this.handleModelDeleted(payload, origin);

        break;
      }

      case 'request_failed': {
        await this.handleRequestFailed(payload, origin);

        break;
      }
      default:
        throw new NexxusWorkerUnsupportedEventException(
          `The Transport Manager doesn't handle "${(payload as NexxusBaseQueuePayload).event}" events`
        );
    }
  }

  /**
   * Tell the connection that sent a request that subscribers weren't told about
   * its changes: `not_notified`, for the items the message names, or for the
   * whole request when it names none. Nothing is sent for a `request_failed`
   * that was dead-lettered.
   */
  protected async onDeadLetter(
    message: NexxusQueueMessage<NexxusTransportManagerPayload>,
    _error: unknown,
    _cause: NexxusDeadLetterCause
  ): Promise<void> {
    const payload = message.payload;

    if (payload.event === 'request_failed') {
      return;
    }

    const origin = NexxusRequestOrigin.parse(payload.origin);

    if (!origin) {
      return;
    }

    NexxusTransportManagerWorker.logger.info(
      `Request "${origin.requestId}" failed: not_notified`,
      { requestId: origin.requestId, reason: 'not_notified' },
      NexxusTransportManagerWorker.loggerLabel
    );

    const transport = await this.originTransport(origin);

    if (transport === null) {
      return;
    }

    const notNotified = NexxusTransportManagerWorker.NOT_NOTIFIED_MESSAGE;
    const failure: NexxusRequestFailure = Array.isArray(payload.items)
      ? { items: payload.items.map(index => ({ index, reason: 'not_notified' as const, message: notNotified })) }
      : { reason: 'not_notified', message: notNotified };

    await this.publish(transport, { event: 'request_failed', origin: origin.toString(), ...failure });
  }

  /**
   * Pass a request's failure, sent by the Writer, on to the transport holding
   * the connection that sent the request. Nothing is sent when that connection
   * is gone. A failed publish fails the message, so it's retried.
   */
  private async handleRequestFailed(payload: NexxusRequestFailedPayload, origin: NexxusRequestOrigin | null): Promise<void> {
    if (!origin?.connection) {
      NexxusTransportManagerWorker.logger.warn(
        `Dropped a request_failed with no connection to tell, from origin "${payload.origin}"`,
        NexxusTransportManagerWorker.loggerLabel
      );

      return;
    }

    const transport = await this.originTransport(origin);

    if (transport === null) {
      return;
    }

    const reasons = payload.items ? [ ...new Set(payload.items.map(item => item.reason)) ] : [ payload.reason ];

    NexxusTransportManagerWorker.logger.info(
      `Telling the connection that sent request "${origin.requestId}" it failed: ${reasons.join(', ')}`,
      { requestId: origin.requestId, reasons, transport },
      NexxusTransportManagerWorker.loggerLabel
    );

    await NexxusBaseWorker.messageQueue.publishMessage(transport, payload);
  }

  /** Tell subscribers about new records. Filters are tested against the records themselves. */
  private async handleModelCreated(payload: NexxusTransportManagerModelCreatedPayload, origin: NexxusRequestOrigin | null): Promise<void> {
    await this.fanOut(payload, origin, payload.data.map(record => ({
      channel: NexxusTransportManagerWorker.channelOf(record),
      filterTarget: record,
      event: (channels: string[]): NexxusTransportModelCreatedPayload => ({
        event: 'model_created',
        model: record,
        metadata: { channels }
      })
    })));
  }

  /**
   * Tell subscribers about updated records. Filters are tested against each
   * record as it is after the update: what the Writer read back, with its
   * identity merged in.
   */
  private async handleModelUpdated(payload: NexxusTransportManagerModelUpdatedPayload, origin: NexxusRequestOrigin | null): Promise<void> {
    await this.fanOut(payload, origin, payload.data.map(record => {
      const identity = { id: record.id, type: record.type, appId: record.appId, userId: record.userId };

      return {
        channel: NexxusTransportManagerWorker.channelOf(record),
        filterTarget: { ...record.partialModel, ...identity },
        event: (channels: string[]): NexxusTransportModelUpdatedPayload => ({
          event: 'model_updated',
          model: { ...identity, version: record.version },
          patches: record.patches,
          metadata: { channels }
        })
      };
    }));
  }

  /**
   * Tell subscribers about deleted records: the identity, nothing more. Filters
   * are tested against each record as it was just before the delete: its
   * identity plus the filterable fields the Writer read back.
   */
  private async handleModelDeleted(payload: NexxusTransportManagerModelDeletedPayload, origin: NexxusRequestOrigin | null): Promise<void> {
    await this.fanOut(payload, origin, payload.data.map(record => {
      const model = { id: record.id, type: record.type, appId: record.appId, userId: record.userId };

      return {
        channel: NexxusTransportManagerWorker.channelOf(record),
        filterTarget: { ...record.partialModel, ...model },
        event: (channels: string[]): NexxusTransportModelDeletedPayload => ({
          event: 'model_deleted',
          model,
          metadata: { channels }
        })
      };
    }));
  }

  /**
   * Tell every connection subscribed to any of a message's changes, with one
   * `device_message` per connection holding all of its events, in the
   * request's order; connections that get exactly the same events share one.
   * The message for the connection that sent the request, which tells it the
   * request succeeded, is published once the others are (see
   * `takeSenderMessage`).
   */
  private async fanOut(
    payload: NexxusModelChangesPayload,
    origin: NexxusRequestOrigin | null,
    changes: NexxusFanOutChange[]
  ): Promise<void> {
    const lookups: NexxusFanOutLookups = { activeScopes: new Map(), devices: new Map(), filters: new Map(), compiled: new Map() };
    const routes = new Map<NexxusDeviceTransportString, NexxusFanOutMatch[]>();

    for (const [ change, { channel, filterTarget } ] of changes.entries()) {
      const matched = await this.getDevicesFromGeneratedChannels(channel, filterTarget, lookups);

      for (const [ route, channelKeys ] of matched.entries()) {
        routes.set(route, [ ...(routes.get(route) ?? []), { change, channels: Array.from(channelKeys).sort() } ]);
      }
    }

    const messages: NexxusFanOutMessage[] = [];

    for (const [ transport, groups ] of NexxusTransportManagerWorker.groupRoutesForFanOut(routes).entries()) {
      let connectionCount = 0;
      const changesReached = new Set<number>();

      for (const { matches, recipients } of groups) {
        connectionCount += recipients.length;

        for (const { change } of matches) {
          changesReached.add(change);
        }

        messages.push({
          transport,
          payload: {
            event: 'device_message',
            recipients,
            events: matches.map(({ change, channels }) => changes[change]!.event(channels))
          }
        });
      }

      NexxusTransportManagerWorker.logger.info(
        `Notifying ${connectionCount} connection(s) about ${changesReached.size} change(s) via transport: "${transport}" ` +
        `in ${groups.length} message(s)`,
        {
          appId: changes[0]?.channel.appId,
          event: payload.event,
          transport,
          connectionCount,
          changeCount: changesReached.size,
          messageCount: groups.length,
          requestId: origin?.requestId
        },
        NexxusTransportManagerWorker.loggerLabel
      );
    }

    const senderMessage = await this.takeSenderMessage(messages, origin, payload.items);

    await this.publishFanOut(messages);

    if (senderMessage) {
      await this.publishFanOut([ senderMessage ]);
    }
  }

  /**
   * Take the message that reaches the connection that sent the request out of
   * `messages`, marked with the request's `origin`, and `items` when given, so
   * its transport tells the connection the request succeeded, after its
   * events. When none reaches it, it's a message with no recipients and no
   * events, for that connection's transport. Null for a request that came
   * without a connection, or whose connection is gone.
   */
  private async takeSenderMessage(
    messages: NexxusFanOutMessage[],
    origin: NexxusRequestOrigin | null,
    items: Array<number> | undefined
  ): Promise<NexxusFanOutMessage | null> {
    const sender = origin?.connection;

    if (!origin || !sender) {
      return null;
    }

    const marks = { origin: origin.toString(), ...(items ? { items } : {}) };
    const reaching = messages.findIndex(({ payload }) => payload.recipients.some(recipient =>
      recipient.deviceId === sender.deviceId && recipient.connectionId === sender.connectionId
    ));

    if (reaching !== -1) {
      const [ message ] = messages.splice(reaching, 1);

      return { transport: message!.transport, payload: { ...message!.payload, ...marks } };
    }

    const transport = await this.originTransport(origin);

    if (transport === null) {
      return null;
    }

    return { transport, payload: { event: 'device_message', recipients: [], events: [], ...marks } };
  }

  /**
   * The transport queue of the connection that sent a request. Null when the
   * request came without one, or the connection is gone or closing.
   */
  private async originTransport(origin: NexxusRequestOrigin): Promise<string | null> {
    const sender = origin.connection;

    if (!sender) {
      return null;
    }

    const transport = await NexxusDevice.getConnectionTransport(sender.deviceId, sender.connectionId);

    if (transport === null) {
      NexxusTransportManagerWorker.logger.debug(
        `Connection "${sender.connectionId}" of device "${sender.deviceId}" is gone; it isn't told how request "${origin.requestId}" ended`,
        { requestId: origin.requestId, deviceId: sender.deviceId, connectionId: sender.connectionId },
        NexxusTransportManagerWorker.loggerLabel
      );
    }

    return transport;
  }

  /**
   * Publish every fan-out message and wait until the broker has confirmed them
   * all. Unlike `publish()`, a failure fails the event: the Transport Manager
   * has no write of its own to repeat, so the event is retried — and
   * dead-lettered if it keeps failing — rather than lost. A device may then get
   * the same event twice, which it recognises by `version` on an update and by
   * `id` otherwise.
   *
   * Every publish settles before the failure is thrown, so a retry never
   * overlaps publishes still in flight.
   */
  private async publishFanOut(messages: NexxusFanOutMessage[]): Promise<void> {
    const results = await Promise.allSettled(
      messages.map(({ transport, payload }) => NexxusBaseWorker.messageQueue.publishMessage(transport, payload))
    );
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');

    if (failed) {
      throw failed.reason;
    }
  }

  /** The channel a record's changes are on. */
  private static channelOf(record: { id?: string; type: string; appId: string; userId?: string }): NexxusBaseSubscriptionChannel {
    return { appId: record.appId, userId: record.userId, model: record.type, modelId: record.id };
  }

  /**
   * Batches the connections into as few transport messages as possible: one
   * per (transport, distinct set of changes on distinct channels).
   *
   * A `device_message` carries `recipients` as an array precisely so a single
   * publish can serve many connections, but each event's `metadata.channels`
   * is shared by every recipient in that message — clients use it to
   * correlate the event with their local subscription containers — so
   * connections that matched different changes, or a change on different
   * channels, cannot be merged into the same message. Connections that
   * matched the same can, which is the common case: most recipients come from
   * the same unfiltered channels, so a fan-out to N connections collapses to a
   * handful of messages instead of N.
   */
  private static groupRoutesForFanOut(
    routes: Map<NexxusDeviceTransportString, NexxusFanOutMatch[]>
  ): Map<NexxusQueueName, NexxusFanOutGroup[]> {
    const transportToGroups = new Map<NexxusQueueName, Map<string, NexxusFanOutGroup>>();

    for (const [ route, matches ] of routes.entries()) {
      const [ deviceId, transport, connectionId ] = route.split('|') as [ string, NexxusQueueName, string ];
      // Changes come in the message's order and each one's channels sorted, so
      // two connections that matched the same get the same signature.
      const signature = JSON.stringify(matches);

      let groups = transportToGroups.get(transport);

      if (!groups) {
        groups = new Map();
        transportToGroups.set(transport, groups);
      }

      const existing = groups.get(signature);

      if (existing) {
        existing.recipients.push({ deviceId, connectionId });
      } else {
        groups.set(signature, { matches, recipients: [ { deviceId, connectionId } ] });
      }
    }

    return new Map(
      Array.from(transportToGroups.entries()).map(([ transport, groups ]) => [ transport, Array.from(groups.values()) ])
    );
  }

  /** What `cache` holds under `key`, read with `read` the first time it's asked for. */
  private static cached<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
    let value = cache.get(key);

    if (!value) {
      value = read();
      cache.set(key, value);
    }

    return value;
  }

  /**
   * Resolves every device that should hear about a change on `channel`, mapped
   * to the channel keys it matched on. `filterTarget` is what filtered
   * subscriptions are tested against (see the `handleModel*` callers).
   *
   * Every Redis read goes through `lookups`, so the changes of one message
   * read each channel once.
   */
  private async getDevicesFromGeneratedChannels(
    channel: NexxusBaseSubscriptionChannel,
    filterTarget: Partial<INexxusAppModel>,
    lookups: NexxusFanOutLookups
  ): Promise<Map<NexxusDeviceTransportString, Set<string>>> {
    const deviceToChannelsMap = new Map<NexxusDeviceTransportString, Set<string>>();

    const app = NexxusTransportManagerWorker.loadedApps.get(channel.appId);

    if (!app) {
      NexxusTransportManagerWorker.logger.warn(
        `Application not found for appId: "${channel.appId}" when getting devices for channel: ${JSON.stringify(channel)}`,
        NexxusTransportManagerWorker.loggerLabel
      );

      return deviceToChannelsMap;
    }

    // Every generated pattern below shares this channel's `model`, so the
    // schema filters get compiled against is constant for the whole call.
    // getAppModelSchema() deep-clones the model's fields on every call, so
    // resolve it at most once — lazily, because it throws for a model type the
    // app doesn't declare and channels with no filtered subscriber never need it.
    let appModelSchema: NexxusModelDef | undefined;
    const getAppModelSchema = (): NexxusModelDef => appModelSchema ??= app.getAppModelSchema(channel.model);

    // The scope registry tells which (modelId/userId) combinations have any
    // subscriber at all — patterns not present here are skipped entirely
    // instead of doing a speculative Redis lookup that would (a) almost always
    // miss and (b) bloat Redis's client-tracking table with forever-stale
    // entries.
    const activeScopes = await NexxusTransportManagerWorker.cached(
      lookups.activeScopes,
      `${channel.appId}|${channel.model}`,
      () => NexxusRedisSubscription.getActiveScopes(channel.appId, channel.model)
    );

    if (activeScopes.size === 0) {
      // Nobody subscribed to this (appId, model) at any scope. Done.
      return deviceToChannelsMap;
    }

    // Generate all base channels (without filters)
    const baseChannels = NexxusRedisSubscription.generateSubscriptionPatterns(channel);

    for (const channelPattern of baseChannels) {
      // Skip patterns whose scope has no subscribers — the work done below
      // for this pattern would all be empty answers.
      if (!activeScopes.has(NexxusRedisSubscription.buildScopeDescriptor(channelPattern))) {
        continue;
      }

      // Get devices from unfiltered subscription
      const unfilteredSub = new NexxusRedisSubscription(channelPattern);
      const unfilteredChannelKey = unfilteredSub.getKey();
      const unfilteredDevices = await NexxusTransportManagerWorker.cached(
        lookups.devices,
        unfilteredChannelKey,
        () => unfilteredSub.getAllDevices()
      );

      // Add unfiltered channel to each device
      for (const deviceId of unfilteredDevices) {
        if (!deviceToChannelsMap.has(deviceId)) {
          deviceToChannelsMap.set(deviceId, new Set());
        }
        deviceToChannelsMap.get(deviceId)!.add(unfilteredChannelKey);
      }

      if (unfilteredDevices.size > 0) {
        NexxusTransportManagerWorker.logger.debug(
          `Found ${unfilteredDevices.size} devices for unfiltered channel: ${unfilteredChannelKey}`,
          { channel: channelPattern, size: unfilteredDevices.size },
          NexxusTransportManagerWorker.loggerLabel
        );
      }

      const filters = await NexxusTransportManagerWorker.cached(
        lookups.filters,
        unfilteredChannelKey,
        () => NexxusRedisSubscription.getAllFilters(channelPattern)
      );

      // For each filter, test if the change matches
      for (const [ filterId, filterQuery ] of Object.entries(filters)) {
        const filteredSub = new NexxusRedisSubscription(channelPattern, filterId);
        const filteredChannelKey = filteredSub.getKey();

        if (!lookups.compiled.has(filteredChannelKey)) {
          // A stored filter that no longer compiles — a schema change removed a
          // field it names, say — is skipped. Failing the message for it would
          // keep the change from every other subscriber.
          try {
            lookups.compiled.set(filteredChannelKey, new NexxusFilterQuery(filterQuery, getAppModelSchema()));
          } catch (e) {
            NexxusTransportManagerWorker.logger.warn(
              `Skipping stored filter "${filterId}" on channel ${JSON.stringify(channelPattern)}: ${(e as Error).message}`,
              { filterId, channel: channelPattern },
              NexxusTransportManagerWorker.loggerLabel
            );

            lookups.compiled.set(filteredChannelKey, null);
          }
        }

        const filter = lookups.compiled.get(filteredChannelKey);

        if (!filter || !filter.test(filterTarget)) {
          continue;
        }

        const filteredDevices = await NexxusTransportManagerWorker.cached(
          lookups.devices,
          filteredChannelKey,
          () => filteredSub.getAllDevices()
        );

        // Add filtered channel to each device
        for (const deviceId of filteredDevices) {
          if (!deviceToChannelsMap.has(deviceId)) {
            deviceToChannelsMap.set(deviceId, new Set());
          }
          deviceToChannelsMap.get(deviceId)!.add(filteredChannelKey);
        }

        if (filteredDevices.size > 0) {
          NexxusTransportManagerWorker.logger.debug(
            `Found ${filteredDevices.size} devices for filtered channel: ${filteredChannelKey}`,
            { channel: channelPattern, size: filteredDevices.size },
            NexxusTransportManagerWorker.loggerLabel
          );
        }
      }
    }

    NexxusTransportManagerWorker.logger.debug(
      `Total ${deviceToChannelsMap.size} unique devices to notify for channel: ${JSON.stringify(channel)}`,
      { channel, size: deviceToChannelsMap.size },
      NexxusTransportManagerWorker.loggerLabel
    );

    return deviceToChannelsMap;
  }
}
