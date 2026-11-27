import { INexxusAppModel } from '../models/AppModel';
import { NexxusJsonPatchOperation } from '../common/JsonPatch';

export interface NexxusBaseQueuePayload {
  event: string;
  [key: string]: any;
}

/*
 * Every `model_*` message carries `origin`: the write request it comes from,
 * and the connection that sent it (see `NexxusRequestOrigin`). Its `data`
 * holds the request's records: as the API sends them, a record's place in
 * `data` is its place in the request's `items`.
 */

/** Which record: its id, model type and application. */
export type NexxusModelIdentity = { id: string; type: string; appId: string; };

/** A record to update, and its patches: applied in order, as one write. */
export type NexxusModelUpdatedRecord = NexxusModelIdentity & { patches: Array<NexxusJsonPatchOperation>; };

export type NexxusModelCreatedPayload = { event: 'model_created'; data: Array<INexxusAppModel>; origin: string; };
export type NexxusModelUpdatedPayload = { event: 'model_updated'; data: Array<NexxusModelUpdatedRecord>; origin: string; };
export type NexxusModelDeletedPayload = { event: 'model_deleted'; data: Array<NexxusModelIdentity>; origin: string; };

export type NexxusModelDeletedData = Pick<INexxusAppModel, 'id' | 'type' | 'appId' | 'userId'>;

// Built-in worker payloads
export type NexxusWriterPayload = NexxusModelCreatedPayload | NexxusModelUpdatedPayload | NexxusModelDeletedPayload;

/*
 * What reaches the Transport Manager: the records the Writer wrote, or a
 * transient model's records straight from the API. `items` lists the places in
 * the request's `items` of the ones written, when they aren't all of them.
 */

/**
 * A record as the Writer updated it: its stored owner, its version after the
 * write, and its patches, the request's then the one setting `updatedAt`.
 * `partialModel` holds the fields read back after the write, for testing
 * filtered subscriptions; it doesn't reach clients.
 */
export type NexxusTransportManagerUpdatedRecord = NexxusModelIdentity & Pick<INexxusAppModel, 'userId' | 'version'> & {
  patches: Array<NexxusJsonPatchOperation>;
  partialModel: Partial<INexxusAppModel>;
};

/**
 * A record as the Writer deleted it: its stored owner, and `partialModel`, its
 * filterable fields as they were just before the delete, for testing filtered
 * subscriptions; it doesn't reach clients.
 */
export type NexxusTransportManagerDeletedRecord = NexxusModelIdentity & Pick<INexxusAppModel, 'userId'> & {
  partialModel: Partial<INexxusAppModel>;
};

export type NexxusTransportManagerModelCreatedPayload = {
  event: 'model_created';
  data: Array<INexxusAppModel>;
  items?: Array<number>;
  origin: string;
}

export type NexxusTransportManagerModelUpdatedPayload = {
  event: 'model_updated';
  data: Array<NexxusTransportManagerUpdatedRecord>;
  items?: Array<number>;
  origin: string;
}

export type NexxusTransportManagerModelDeletedPayload = {
  event: 'model_deleted';
  data: Array<NexxusTransportManagerDeletedRecord>;
  items?: Array<number>;
  origin: string;
}

/**
 * Why a write request failed:
 *
 *   - `not_found`: the record to update or delete doesn't exist
 *   - `invalid`: the request can't be carried out, however often it's retried
 *   - `error`: it kept failing until its retries ran out
 *   - `not_notified`: the write is stored, but subscribers weren't told about it
 */
export type NexxusRequestFailureReason = 'not_found' | 'invalid' | 'error' | 'not_notified';

/**
 * One item of a write request that failed: its place in the request's
 * `items`, why it failed, and `message`, what went wrong in words fit for the
 * client.
 */
export type NexxusRequestFailedItem = {
  index: number;
  reason: NexxusRequestFailureReason;
  message: string;
};

/**
 * How a write request failed: `reason` and `message` when all of it failed
 * for the same reason; otherwise `items`, the items that failed, each with its
 * own.
 */
export type NexxusRequestFailure =
  | { reason: NexxusRequestFailureReason; message: string; items?: never; }
  | { items: Array<NexxusRequestFailedItem>; reason?: never; message?: never; };

/**
 * A write request failed, in part or whole. `origin` names the request and the
 * connection that sent it (see `NexxusRequestOrigin`).
 *
 * The Writer sends it to the Transport Manager, which also sends its own when
 * it gives up on telling subscribers about a change. The Transport Manager
 * routes each to the transport holding the connection, which tells it.
 *
 * Only the main pipeline carries it: Writer → Transport Manager → transport.
 * Support for customizable pipelines comes later.
 */
export type NexxusRequestFailedPayload = { event: 'request_failed'; origin: string; } & NexxusRequestFailure;

export type NexxusTransportManagerPayload =
  | NexxusTransportManagerModelCreatedPayload
  | NexxusTransportManagerModelUpdatedPayload
  | NexxusTransportManagerModelDeletedPayload
  | NexxusRequestFailedPayload;

/**
 * Metadata for transport-bound model events (create/update/delete alike).
 * Carries the channels that matched the subscription router for this device,
 * so the client can correlate the event with its local subscription containers.
 */
export interface NexxusTransportMetadata {
  channels: Array<string>;
  /** On the event sent to the connection that sent the write request: the request's id. */
  requestId?: string;
}

/**
 * Payload for any transport worker - model created
 */
export type NexxusTransportModelCreatedPayload = {
  event: 'model_created';
  model: INexxusAppModel;
  metadata: NexxusTransportMetadata;
};

/**
 * Payload for any transport worker - model deleted
 */
export type NexxusTransportModelDeletedPayload = {
  event: 'model_deleted';
  model: NexxusModelDeletedData;
  metadata: NexxusTransportMetadata;
};

/**
 * Payload for any transport worker - model updated.
 * All patches in a single event target the same model — its identity is hoisted
 * into `model`, and the matched channels into top-level `metadata`. Per-patch
 * metadata is intentionally absent (it was redundant across patches of the same
 * update event under the previous shape).
 */
export type NexxusTransportModelUpdatedPayload = {
  event: 'model_updated';
  /**
   * Includes `version` — the post-update version stamp assigned by the adapter.
   * Clients use it for gap detection: apply if `model.version === local.version + 1`,
   * request a fresh GET if there's a gap, ignore if it's already been applied.
   */
  model: Pick<INexxusAppModel, 'id' | 'type' | 'appId' | 'userId' | 'version'>;
  patches: Array<NexxusJsonPatchOperation>;
  metadata: NexxusTransportMetadata;
};

/** A model event, as a transport sends it to a connection. */
export type NexxusTransportModelEventPayload =
  | NexxusTransportModelCreatedPayload
  | NexxusTransportModelUpdatedPayload
  | NexxusTransportModelDeletedPayload;

/** One connection of a device, as a transport message addresses it. */
export type NexxusTransportRecipient = {
  deviceId: string;
  connectionId: string;
};

/**
 * Deliver model events to connections: every recipient gets all of `events`,
 * in order. The shape is identical across transports; each transport
 * translates the events into its own wire format inside its `sendToConnection`
 * implementation.
 */
export type NexxusTransportDeviceMessagePayload = {
  event: 'device_message';
  recipients: Array<NexxusTransportRecipient>;
  /** The changes of one write request, in the request's order. */
  events: Array<NexxusTransportModelEventPayload>;
  /**
   * The write request the changes come from (see `NexxusRequestOrigin`), on the
   * message for the connection that sent it. That connection's transport tells
   * it the request succeeded, after its events. When none of the changes reach
   * the connection, the Transport Manager sends one with no recipients and no
   * events, just for this.
   */
  origin?: string;
  /**
   * With `origin`: the places in the request's `items` of the changes that went
   * through, when they aren't all of it.
   */
  items?: Array<number>;
};

/**
 * Sent to the connection that sent a write request, once the request went
 * through and its changes' subscribers were told. `items` lists the places in
 * the request's `items` of the changes that went through, when they aren't all
 * of it; the others are named by a `request_failed`.
 */
export type NexxusTransportRequestCompletedPayload = {
  event: 'request_completed';
  requestId: string;
  items?: Array<number>;
};

/** Sent to the connection that sent a write request that failed, in part or whole. */
export type NexxusTransportRequestFailedPayload = { event: 'request_failed'; requestId: string; } & NexxusRequestFailure;

/**
 * What a transport sends one connection: a model event, or how a write request
 * the connection sent ended. Each transport translates it into its own wire
 * format.
 */
export type NexxusTransportConnectionPayload =
  | NexxusTransportModelEventPayload
  | NexxusTransportRequestCompletedPayload
  | NexxusTransportRequestFailedPayload;

/**
 * These devices' sessions were ended by logout: drop every connection they have
 * on this transport. Sent by the API to each volatile transport a device has a
 * connection on — a persistent transport holds no connection to drop.
 */
export type NexxusTransportDeviceLogoutPayload = {
  event: 'device_logout';
  deviceIds: Array<string>;
};

/**
 * These connections were evicted, to keep their devices within their
 * application's cap on connections, and are torn down already: close them.
 * Sent by the volatile transport whose registration took a device over its
 * cap, to the queue of each transport an evicted connection is on.
 */
export type NexxusTransportConnectionEvictedPayload = {
  event: 'connection_evicted';
  connections: Array<NexxusTransportRecipient>;
};

/**
 * Canonical payload consumed by ALL transport workers (volatile and persistent
 * alike), discriminated on `event`.
 */
export type NexxusTransportWorkerPayload =
  | NexxusTransportDeviceMessagePayload
  | NexxusTransportDeviceLogoutPayload
  | NexxusTransportConnectionEvictedPayload
  | NexxusRequestFailedPayload;

// Map of built-in queue names to their payloads
export interface NexxusBuiltInQueuePayloadMap {
  'writer': NexxusWriterPayload;
  'transport-manager': NexxusTransportManagerPayload;
}

// Map of dynamic queue patterns to their payloads.
// All transport-worker queues carry the same canonical payload; the queue-name
// prefix only identifies which transport worker pool consumes from it.
export interface NexxusDynamicQueuePayloadMap {
  'websockets-transport': NexxusTransportWorkerPayload;
  'mqtt-transport': NexxusTransportWorkerPayload;
}

// Built-in queue names (static)
export type NexxusBuiltInQueueName = keyof NexxusBuiltInQueuePayloadMap;

// Dynamic queue patterns
export type NexxusDynamicQueueType = keyof NexxusDynamicQueuePayloadMap;

export type NexxusDynamicQueuePattern = keyof NexxusDynamicQueuePayloadMap;

// Dynamic queue names: pattern_number (e.g., "websockets_1", "mqtt_2")
export type NexxusDynamicQueueName<T extends NexxusDynamicQueuePattern = NexxusDynamicQueuePattern> = `${T}_${number}`;

// All known queue types
export type NexxusKnownQueueName =
  | NexxusBuiltInQueueName
  | NexxusDynamicQueueName;

// Queue name can be known or any string (for plugins)
export type NexxusQueueName = NexxusKnownQueueName | (string & {});

// Helper to extract pattern from queue name
type ExtractQueuePattern<Q extends string> =
  Q extends `${infer Pattern}_${number}`
    ? Pattern extends NexxusDynamicQueuePattern
      ? Pattern
      : never
    : never;

// Helper to extract queue type from dynamic queue name
export type ExtractQueueType<Q extends string> =
  Q extends `${infer Type}_${number}`
  ? Type extends NexxusDynamicQueueType
    ? Type
    : never
  : never;

// Get payload type for a queue name
export type NexxusQueuePayload<Q extends NexxusQueueName> =
  Q extends NexxusBuiltInQueueName
    ? NexxusBuiltInQueuePayloadMap[Q]
    : Q extends NexxusDynamicQueueName
      ? ExtractQueuePattern<Q> extends NexxusDynamicQueuePattern
        ? NexxusDynamicQueuePayloadMap[ExtractQueuePattern<Q>]
        : NexxusBaseQueuePayload
      : NexxusBaseQueuePayload;
