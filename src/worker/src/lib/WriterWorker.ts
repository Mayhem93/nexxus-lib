import {
  ConfigCliArgs,
  ConfigEnvVars,
  NexxusQueueName,
  NexxusWriterPayload,
  NexxusModelCreatedPayload,
  NexxusModelUpdatedPayload,
  NexxusModelDeletedPayload,
  NexxusModelUpdatedRecord,
  NexxusModelIdentity,
  NexxusTransportManagerPayload,
  NexxusTransportManagerUpdatedRecord,
  NexxusTransportManagerDeletedRecord,
  NexxusApplication,
  NexxusAppModel,
  NexxusJsonPatch,
  NexxusBaseQueuePayload,
  NexxusException,
  NexxusRequestOrigin,
  NexxusRequestFailureReason,
  NexxusRequestFailure,
  NexxusRequestFailedItem,
  INexxusAppModel,
  UnknownApplicationException
} from '@mayhem93/nexxus-core-lib';
import {
  NexxusDatabaseItemsFailedException,
  type NexxusDatabaseItemFailure,
  type NexxusDbItemResults
} from '@mayhem93/nexxus-database-lib';
import { NexxusQueueMessage, NexxusDeadLetterCause } from '@mayhem93/nexxus-message-queue-lib';
import { NexxusModelFieldCache } from '@mayhem93/nexxus-redis';
import {
  NexxusBaseWorker,
  NexxusBaseWorkerEvents,
  NexxusBaseWorkerConfig,
  NexxusBaseWorkerStats,
  NexxusWorkerServices
} from './BaseWorker';
import { NexxusWorkerUnsupportedEventException } from './Exceptions';

import * as path from "node:path";

export type NexxusWriterWorkerConfig = NexxusBaseWorkerConfig & {
  name: string;
  /** Class name of the logger service (see `NexxusApiConfig.logger`). */
  logger: string;
  /** Class name of the database adapter (see `NexxusApiConfig.database`). */
  database: string;
  /** Class name of the message-queue adapter (see `NexxusApiConfig.message_queue`). */
  message_queue: string;
}

type NexxusWriterWorkerEvents = NexxusBaseWorkerEvents & {
  message: [string];
};

type NexxusWriterWorkerStats = NexxusBaseWorkerStats & {}

/** What the Writer passes on to the Transport Manager for a record it wrote. */
type NexxusWrittenRecord = INexxusAppModel | NexxusTransportManagerUpdatedRecord | NexxusTransportManagerDeletedRecord;

/**
 * What became of one record of a message. A written one carries what to pass
 * on to the Transport Manager: `null` when there's nothing to tell subscribers.
 */
type NexxusWriterOutcome =
  | { status: 'written'; record: NexxusWrittenRecord | null }
  | { status: 'failed'; reason: NexxusRequestFailureReason; message: string };

/** Outcomes by the record's place in the message's `data`, which is its place in the request. */
type NexxusWriterOutcomes = Map<number, NexxusWriterOutcome>;

/** A record's identity, as the log lines about it name it. */
type NexxusWriterLoggedRecord = { id?: string; type: string; appId: string };

export class NexxusWriterWorker extends NexxusBaseWorker<
  NexxusWriterWorkerConfig,
  NexxusWriterWorkerEvents,
  NexxusWriterPayload,
  NexxusWriterWorkerStats
> {
  protected nodeRole: string = 'writer';
  protected queueName: NexxusQueueName = 'writer';
  protected static loggerLabel: Readonly<string> = 'NxxWriterWorker';
  protected static cliArgs: ConfigCliArgs = [];
  protected static envVars: ConfigEnvVars = [];
  protected static schemaPath: string = path.join(__dirname, '../../src/schemas/writer-worker.schema.json');

  /**
   * Read back from the database on updates and deletes, on apps with users:
   * their events name the record's owner, not whoever made the change.
   */
  private static readonly OWNER_FIELDS: ReadonlySet<string> = new Set([ 'userId' ]);

  /** The built-in fields the field cache holds for every record, besides its model's `acl: true` fields. */
  private static readonly CACHED_BUILTINS: ReadonlyArray<string> = [ 'id', 'createdAt', 'userId' ];

  /** What a client is told about a request whose retries ran out. */
  private static readonly RETRIES_EXHAUSTED_MESSAGE = 'An unexpected error occurred while carrying out the request.';

  /**
   * What became of each record of a message, kept between its tries, so a
   * retry only does the records still pending. Keyed by the message, which
   * the message queue hands every try of a delivery.
   */
  private readonly outcomes: WeakMap<NexxusQueueMessage<NexxusWriterPayload>, NexxusWriterOutcomes> = new WeakMap();

  constructor(services: NexxusWorkerServices) {
    super(services);
  }

  /**
   * Write a message's records, with one database call per try. A record that
   * fails in a way worth retrying fails the try, and the next one does only
   * the records still pending; on the last try, it fails with `error`. Once
   * every record is settled, what they came to is passed on (see `finish`).
   */
  protected async processMessage(msg: NexxusQueueMessage<NexxusWriterPayload>): Promise<void> {
    NexxusWriterWorker.logger.debug('Processing message', { payload: msg.payload }, NexxusWriterWorker.loggerLabel);

    const payload = msg.payload;
    const origin = NexxusRequestOrigin.parse(payload.origin);
    const outcomes = this.outcomes.get(msg) ?? new Map<number, NexxusWriterOutcome>();

    this.outcomes.set(msg, outcomes);

    let error: unknown;

    switch (payload.event) {
      case 'model_created':
        error = await this.createRecords(payload, NexxusWriterWorker.pending(payload, outcomes), outcomes, origin);

        break;

      case 'model_updated':
        error = await this.updateRecords(payload, NexxusWriterWorker.pending(payload, outcomes), outcomes, origin);

        break;

      case 'model_deleted':
        error = await this.deleteRecords(payload, NexxusWriterWorker.pending(payload, outcomes), outcomes, origin);

        break;

      default:
        throw new NexxusWorkerUnsupportedEventException(
          `The Writer doesn't handle "${(payload as NexxusBaseQueuePayload).event}" events`
        );
    }

    const stillPending = NexxusWriterWorker.pending(payload, outcomes);

    if (stillPending.length > 0) {
      // Tried again: after a delay, or, while a service is down, once it's back
      // without using up a retry.
      if ((msg.retriesLeft ?? 0) > 0 || !this.isAvailable) {
        throw error;
      }

      for (const position of stillPending) {
        this.giveUp(payload, position, outcomes, 'error', NexxusWriterWorker.RETRIES_EXHAUSTED_MESSAGE, error, origin);
      }
    }

    await this.finish(msg, outcomes, origin, true);
  }

  /**
   * Finish a message given up on whole: its records not settled yet failed
   * with `invalid` and the error's message when it can't be carried out, and
   * with `error` when its retries ran out. The message is dead-lettered
   * whole already, so nothing more is (see `finish`).
   */
  protected async onDeadLetter(
    message: NexxusQueueMessage<NexxusWriterPayload>,
    error: unknown,
    cause: NexxusDeadLetterCause
  ): Promise<void> {
    const origin = NexxusRequestOrigin.parse(message.payload.origin);
    const outcomes = this.outcomes.get(message) ?? new Map<number, NexxusWriterOutcome>();
    const failure = cause === 'terminal'
      ? { reason: 'invalid' as const, message: (error as Error).message }
      : { reason: 'error' as const, message: NexxusWriterWorker.RETRIES_EXHAUSTED_MESSAGE };
    const records = Array.isArray(message.payload.data) ? message.payload.data.length : 0;

    this.outcomes.delete(message);

    // No records to go by: the request failed whole.
    if (records === 0) {
      await this.requestFailed(origin, failure);

      return;
    }

    for (let position = 0; position < records; position++) {
      if (!outcomes.has(position)) {
        outcomes.set(position, { status: 'failed', ...failure });
      }
    }

    await this.finish(message, outcomes, origin, false);
  }

  /**
   * Create the pending records. Returns the error that left any of them
   * pending, to be tried again.
   */
  private async createRecords(
    payload: NexxusModelCreatedPayload,
    pending: Array<number>,
    outcomes: NexxusWriterOutcomes,
    origin: NexxusRequestOrigin | null
  ): Promise<unknown> {
    if (pending.length === 0) {
      return null;
    }

    const app = NexxusWriterWorker.appOf(payload);
    const models: Array<{ position: number; model: NexxusAppModel }> = [];

    for (const position of pending) {
      try {
        models.push({ position, model: new NexxusAppModel(payload.data[position]!, app.getSchema()) });
      } catch (e) {
        this.refuse(payload, position, outcomes, e, origin);
      }
    }

    if (models.length === 0) {
      return null;
    }

    let failures: ReadonlyArray<NexxusDatabaseItemFailure> = [];
    let error: unknown = null;

    try {
      await NexxusWriterWorker.database.createItems(models.map(({ model }) => model));
    } catch (e) {
      if (!(e instanceof NexxusDatabaseItemsFailedException)) {
        return e;
      }

      failures = e.failures;
      error = e;
    }

    const failureById = new Map(failures.map(failure => [ failure.id, failure ]));
    const storedBefore: Array<{ position: number; model: NexxusAppModel }> = [];

    for (const { position, model } of models) {
      const failure = failureById.get(model.getData().id as string);

      if (failure?.alreadyExists) {
        storedBefore.push({ position, model });
      } else if (failure) {
        this.failed(payload, position, outcomes, failure, origin);
      } else {
        NexxusWriterWorker.logger.info(
          `Model created with ID: "${model.getData().id}" for appId: "${model.getData().appId}"`,
          NexxusWriterWorker.logContext(model.getData(), origin),
          NexxusWriterWorker.loggerLabel
        );

        await this.created(app, position, outcomes, model.getData());
      }
    }

    return (await this.publishStoredBefore(app, storedBefore, outcomes, origin)) ?? error;
  }

  /**
   * Records already stored, by an earlier run of this same message (the API
   * gives every new record its id) that stopped before the message was
   * acknowledged: usually the message-queue connection dropped and the broker
   * redelivered it, or the write's answer timed out and it was retried. That
   * run may not have published, so each stored record is published now.
   * Returns the error that left any of them pending.
   */
  private async publishStoredBefore(
    app: NexxusApplication,
    storedBefore: Array<{ position: number; model: NexxusAppModel }>,
    outcomes: NexxusWriterOutcomes,
    origin: NexxusRequestOrigin | null
  ): Promise<unknown> {
    const byType = new Map<string, Array<{ position: number; model: NexxusAppModel }>>();
    let error: unknown = null;

    for (const entry of storedBefore) {
      const type = entry.model.getData().type;

      byType.set(type, [ ...(byType.get(type) ?? []), entry ]);
    }

    for (const [ type, entries ] of byType) {
      let stored: NexxusDbItemResults<NexxusAppModel>;

      try {
        stored = await NexxusWriterWorker.database.getItems({
          ids: entries.map(({ model }) => model.getData().id as string),
          type,
          appId: app.getData().id as string
        });
      } catch (e) {
        if (!(e instanceof NexxusDatabaseItemsFailedException)) {
          error = e;

          continue;
        }

        stored = e.results as NexxusDbItemResults<NexxusAppModel>;
        error = e;
      }

      for (const { position, model } of entries) {
        const data = model.getData();

        // Not read: tried again.
        if (!stored.has(data.id as string)) {
          continue;
        }

        const record = stored.get(data.id as string);

        if (!record) {
          NexxusWriterWorker.logger.info(
            `Model with ID: "${data.id}" for appId: "${data.appId}" was created by an earlier run and deleted since, nothing to notify`,
            NexxusWriterWorker.logContext(data, origin),
            NexxusWriterWorker.loggerLabel
          );

          outcomes.set(position, { status: 'written', record: null });

          continue;
        }

        NexxusWriterWorker.logger.info(
          `Model with ID: "${data.id}" for appId: "${data.appId}" was created by an earlier run; publishing the stored record`,
          NexxusWriterWorker.logContext(data, origin),
          NexxusWriterWorker.loggerLabel
        );

        await this.created(app, position, outcomes, record.getData());
      }
    }

    return error;
  }

  /**
   * What the field cache holds for a record: the built-in fields above and its
   * model's `acl: true` fields, those the record has. The API reads an entry as
   * all of this, so every write puts all of it.
   */
  private static cacheProjection(app: NexxusApplication, type: string, data: Partial<INexxusAppModel>): Record<string, unknown> {
    const projection: Record<string, unknown> = {};

    for (const field of [ ...NexxusWriterWorker.CACHED_BUILTINS, ...app.getAclFields(type) ]) {
      if (data[field] !== undefined) {
        projection[field] = data[field];
      }
    }

    return projection;
  }

  /**
   * A record is created: it's passed on as stored, and its cache projection is
   * written to the Redis field cache.
   */
  private async created(
    app: NexxusApplication,
    position: number,
    outcomes: NexxusWriterOutcomes,
    data: INexxusAppModel
  ): Promise<void> {
    outcomes.set(position, { status: 'written', record: data });

    if (!app.isAclEnabled()) {
      return;
    }

    // Best-effort — the DB write already succeeded.
    await this.safeFieldCacheOp(
      () => new NexxusModelFieldCache(data.id as string, NexxusWriterWorker.cacheProjection(app, data.type, data)).save(),
      `create cache for "${data.id}"`
    );
  }

  /**
   * Update the pending records, each with one write: its patches in order,
   * then `updatedAt`. Returns the error that left any of them pending, to be
   * tried again.
   */
  private async updateRecords(
    payload: NexxusModelUpdatedPayload,
    pending: Array<number>,
    outcomes: NexxusWriterOutcomes,
    origin: NexxusRequestOrigin | null
  ): Promise<unknown> {
    if (pending.length === 0) {
      return null;
    }

    const app = NexxusWriterWorker.appOf(payload);
    const planned: Array<{ position: number; record: NexxusModelUpdatedRecord; patches: Array<NexxusJsonPatch> }> = [];
    // Read back after the write: the filterable fields, which the Transport
    // Manager routes by; the ACL fields, written through to the field cache;
    // and the owner, which events name rather than whoever made the change.
    const returnFields = new Set<string>(app.hasAuthEnabled() ? NexxusWriterWorker.OWNER_FIELDS : []);
    const updatedAt = Math.floor(Date.now() / 1000);

    for (const position of pending) {
      const record = payload.data[position]!;

      try {
        const modelSchema = app.getAppModelSchema(record.type);
        const metadata = { appId: record.appId, id: record.id, type: record.type };
        const patches = [
          // A copy of each value list: validating normalizes it in place.
          ...record.patches.map(({ op, path, value }) => new NexxusJsonPatch({
            op, path, value: Array.isArray(value) ? [ ...value ] : value, metadata
          })),
          new NexxusJsonPatch({ op: 'replace', path: [ 'updatedAt' ], value: [ updatedAt ], metadata })
        ];

        for (const patch of patches) {
          patch.validate(modelSchema);
        }

        planned.push({ position, record, patches });

        for (const field of app.getModelFilterableFields(record.type)) {
          returnFields.add(field);
        }

        if (app.isAclEnabled()) {
          for (const field of app.getAclFields(record.type)) {
            returnFields.add(field);
          }
        }
      } catch (e) {
        this.refuse(payload, position, outcomes, e, origin);
      }
    }

    if (planned.length === 0) {
      return null;
    }

    let results: NexxusDbItemResults<Partial<INexxusAppModel>>;
    let failures: ReadonlyArray<NexxusDatabaseItemFailure> = [];
    let error: unknown = null;

    try {
      results = await NexxusWriterWorker.database.updateItems(
        planned.flatMap(({ patches }) => patches),
        { returnFields }
      ) as NexxusDbItemResults<Partial<INexxusAppModel>>;
    } catch (e) {
      if (!(e instanceof NexxusDatabaseItemsFailedException)) {
        return e;
      }

      results = e.results as NexxusDbItemResults<Partial<INexxusAppModel>>;
      failures = e.failures;
      error = e;
    }

    const failureById = new Map(failures.map(failure => [ failure.id, failure ]));

    for (const { position, record, patches } of planned) {
      const failure = failureById.get(record.id);
      const updated = results.get(record.id);

      if (failure) {
        this.failed(payload, position, outcomes, failure, origin);
      } else if (!updated) {
        this.notFound(position, outcomes, record, 'update', origin);
      } else {
        await this.updated(app, position, outcomes, record, patches, updated, origin);
      }
    }

    return error;
  }

  /**
   * A record is updated: it's passed on with its patches and what was read
   * back. When its patches touched an ACL field, its whole cache projection is
   * written to the field cache, from what was read back.
   */
  private async updated(
    app: NexxusApplication,
    position: number,
    outcomes: NexxusWriterOutcomes,
    record: NexxusModelUpdatedRecord,
    patches: Array<NexxusJsonPatch>,
    updated: Partial<INexxusAppModel>,
    origin: NexxusRequestOrigin | null
  ): Promise<void> {
    NexxusWriterWorker.logger.info(
      `Model updated with ID: "${record.id}" for appId: "${record.appId}"`,
      NexxusWriterWorker.logContext(record, origin),
      NexxusWriterWorker.loggerLabel
    );

    // The whole projection, not just the fields that changed: a write to an
    // entry that expired creates it anew, and the API reads any entry as
    // complete. What was read back holds all of it.
    if (app.isAclEnabled()) {
      const touched = new Set(patches.flatMap(patch => patch.get().path.map(p => p.split('.')[0])));

      if ([ ...app.getAclFields(record.type) ].some(field => touched.has(field))) {
        await this.safeFieldCacheOp(
          () => new NexxusModelFieldCache(record.id, NexxusWriterWorker.cacheProjection(app, record.type, updated)).save(),
          `update cache for "${record.id}"`
        );
      }
    }

    // The identity, the stored owner (which per-user channels are routed by —
    // never a `userId` the request carries) and the version travel on the
    // record; `partialModel` keeps only the rest of what was read back.
    const partialModel = { ...updated };

    delete partialModel.id;
    delete partialModel.userId;
    delete partialModel.version;

    outcomes.set(position, {
      status: 'written',
      record: {
        id: record.id,
        type: record.type,
        appId: record.appId,
        userId: updated.userId,
        version: updated.version,
        patches: patches.map(patch => {
          const { op, path: paths, value } = patch.get();

          return { op, path: paths, value };
        }),
        partialModel
      }
    });
  }

  /**
   * Delete the pending records. Returns the error that left any of them
   * pending, to be tried again.
   */
  private async deleteRecords(
    payload: NexxusModelDeletedPayload,
    pending: Array<number>,
    outcomes: NexxusWriterOutcomes,
    origin: NexxusRequestOrigin | null
  ): Promise<unknown> {
    if (pending.length === 0) {
      return null;
    }

    const app = NexxusWriterWorker.appOf(payload);
    const planned: Array<{ position: number; record: NexxusModelIdentity; model: NexxusAppModel }> = [];
    // Read back what the Transport Manager routes a delete by, as it was just
    // before the delete: the owner, for per-user channels, and the filterable
    // fields, for filtered subscriptions. A model nobody can subscribe to needs
    // neither, and costs no extra read.
    const returnFields = new Set<string>();

    for (const position of pending) {
      const record = payload.data[position]!;

      try {
        if (app.isSubscribable(record.type)) {
          for (const field of app.getModelFilterableFields(record.type)) {
            returnFields.add(field);
          }

          if (app.hasAuthEnabled()) {
            for (const field of NexxusWriterWorker.OWNER_FIELDS) {
              returnFields.add(field);
            }
          }
        }

        // Trusted path: a delete only needs id/appId/type to address the
        // document, so re-validating the record against the schema would add
        // nothing.
        planned.push({ position, record, model: NexxusAppModel.fromStorage(record as INexxusAppModel) });
      } catch (e) {
        this.refuse(payload, position, outcomes, e, origin);
      }
    }

    if (planned.length === 0) {
      return null;
    }

    let results: NexxusDbItemResults<Partial<INexxusAppModel>>;
    let failures: ReadonlyArray<NexxusDatabaseItemFailure> = [];
    let error: unknown = null;

    try {
      results = await NexxusWriterWorker.database.deleteItems(
        planned.map(({ model }) => model),
        returnFields.size > 0 ? { returnFields } : {}
      ) as NexxusDbItemResults<Partial<INexxusAppModel>>;
    } catch (e) {
      if (!(e instanceof NexxusDatabaseItemsFailedException)) {
        return e;
      }

      results = e.results as NexxusDbItemResults<Partial<INexxusAppModel>>;
      failures = e.failures;
      error = e;
    }

    const failureById = new Map(failures.map(failure => [ failure.id, failure ]));

    for (const { position, record } of planned) {
      const failure = failureById.get(record.id);
      const deleted = results.get(record.id);

      if (failure) {
        this.failed(payload, position, outcomes, failure, origin);
      } else if (!deleted) {
        // Not stored: it never was, or another delete got there first and has
        // told the subscribers.
        this.notFound(position, outcomes, record, 'delete', origin);
      } else {
        await this.deleted(app, position, outcomes, record, deleted, origin);
      }
    }

    return error;
  }

  /** A record is deleted: it's passed on with what was read back, and leaves the field cache. */
  private async deleted(
    app: NexxusApplication,
    position: number,
    outcomes: NexxusWriterOutcomes,
    record: NexxusModelIdentity,
    deleted: Partial<INexxusAppModel>,
    origin: NexxusRequestOrigin | null
  ): Promise<void> {
    NexxusWriterWorker.logger.info(
      `Model deleted with ID: "${record.id}" for appId: "${record.appId}"`,
      NexxusWriterWorker.logContext(record, origin),
      NexxusWriterWorker.loggerLabel
    );

    // The stored owner, which per-user channels are routed by — never a
    // `userId` the request carries. `partialModel` keeps only the rest of what
    // was read back.
    const partialModel = { ...deleted };

    delete partialModel.id;
    delete partialModel.userId;

    outcomes.set(position, {
      status: 'written',
      record: { id: record.id, type: record.type, appId: record.appId, userId: deleted.userId, partialModel }
    });

    if (app.isAclEnabled()) {
      await this.safeFieldCacheOp(
        () => NexxusModelFieldCache.remove(record.id),
        `delete cache for "${record.id}"`
      );
    }
  }

  /**
   * Pass on what a message's records came to, once each is settled, with one
   * message for each of these, when there's something to put in it:
   *
   *   - the records that failed for good (all but the missing ones), to the
   *     dead-letter queue, unless the whole message is dead-lettered already
   *   - the written ones, to the Transport Manager, with `items`, their places
   *     in the request, when they aren't all of it
   *   - the failed ones, to the connection that sent the request, as a
   *     `request_failed`
   */
  private async finish(
    msg: NexxusQueueMessage<NexxusWriterPayload>,
    outcomes: NexxusWriterOutcomes,
    origin: NexxusRequestOrigin | null,
    deadLetter: boolean
  ): Promise<void> {
    const payload = msg.payload;
    const written: Array<number> = [];
    const passOn: Array<NexxusWrittenRecord> = [];
    const failed: Array<NexxusRequestFailedItem> = [];
    const toDeadLetter: Array<number> = [];

    for (let position = 0; position < payload.data.length; position++) {
      const outcome = outcomes.get(position);

      if (outcome?.status === 'written') {
        written.push(position);

        if (outcome.record) {
          passOn.push(outcome.record);
        }
      } else if (outcome?.status === 'failed') {
        failed.push({ index: position, reason: outcome.reason, message: outcome.message });

        if (outcome.reason !== 'not_found') {
          toDeadLetter.push(position);
        }
      }
    }

    if (deadLetter && toDeadLetter.length > 0) {
      try {
        await NexxusBaseWorker.messageQueue.deadLetterMessage(
          'writer',
          { ...payload, data: toDeadLetter.map(position => payload.data[position]) } as NexxusWriterPayload
        );
      } catch (e) {
        // Tried again, with nothing left to write, unless this was the last try.
        if ((msg.retriesLeft ?? 0) > 0) {
          throw e;
        }

        NexxusWriterWorker.logger.error(
          `Could not dead-letter the ${toDeadLetter.length} record(s) given up on: ${(e as Error).message}`,
          { requestId: origin?.requestId },
          NexxusWriterWorker.loggerLabel
        );
      }
    }

    if (passOn.length > 0) {
      await this.publish('transport-manager', {
        event: payload.event,
        data: passOn,
        ...(written.length < payload.data.length ? { items: written } : {}),
        origin: payload.origin
      } as NexxusTransportManagerPayload);
    }

    if (failed.length > 0) {
      await this.requestFailed(origin, NexxusWriterWorker.failure(failed, written.length === 0));
    }

    this.outcomes.delete(msg);
  }

  /**
   * How a request failed: all of it for one reason, when none of it was
   * written and every item failed alike; otherwise item by item.
   */
  private static failure(failed: Array<NexxusRequestFailedItem>, noneWritten: boolean): NexxusRequestFailure {
    const { reason, message } = failed[0]!;

    if (noneWritten && failed.every(item => item.reason === reason && item.message === message)) {
      return { reason, message };
    }

    return { items: failed };
  }

  /**
   * Log how a request failed, and tell the connection that sent it, through
   * the Transport Manager. Nothing is sent for a request that came without a
   * connection.
   */
  private async requestFailed(origin: NexxusRequestOrigin | null, failure: NexxusRequestFailure): Promise<void> {
    if (!origin) {
      return;
    }

    if (failure.items) {
      const reasons = [ ...new Set(failure.items.map(item => item.reason)) ];

      NexxusWriterWorker.logger.info(
        `Request "${origin.requestId}" failed for ${failure.items.length} item(s): ${reasons.join(', ')}`,
        { requestId: origin.requestId, reasons },
        NexxusWriterWorker.loggerLabel
      );
    } else {
      NexxusWriterWorker.logger.info(
        `Request "${origin.requestId}" failed: ${failure.reason}`,
        { requestId: origin.requestId, reason: failure.reason },
        NexxusWriterWorker.loggerLabel
      );
    }

    if (!origin.connection) {
      return;
    }

    await this.publish('transport-manager', { event: 'request_failed', origin: origin.toString(), ...failure });
  }

  /** A record the database couldn't find: it failed with `not_found`. */
  private notFound(
    position: number,
    outcomes: NexxusWriterOutcomes,
    record: NexxusModelIdentity,
    action: 'update' | 'delete',
    origin: NexxusRequestOrigin | null
  ): void {
    NexxusWriterWorker.logger.info(
      `Model with ID: "${record.id}" for appId: "${record.appId}" not found, nothing to ${action}`,
      NexxusWriterWorker.logContext(record, origin),
      NexxusWriterWorker.loggerLabel
    );

    outcomes.set(position, { status: 'failed', reason: 'not_found', message: `Model instance with ID "${record.id}" not found` });
  }

  /**
   * A record the database couldn't write: refused for good, it failed with
   * `invalid`; otherwise it stays pending, to be tried again.
   */
  private failed(
    payload: NexxusWriterPayload,
    position: number,
    outcomes: NexxusWriterOutcomes,
    failure: NexxusDatabaseItemFailure,
    origin: NexxusRequestOrigin | null
  ): void {
    if (failure.terminal) {
      this.giveUp(payload, position, outcomes, 'invalid', failure.reason, failure.reason, origin);
    }
  }

  /** A record that can't be written as sent: it failed with `invalid`. Anything else is thrown. */
  private refuse(
    payload: NexxusWriterPayload,
    position: number,
    outcomes: NexxusWriterOutcomes,
    error: unknown,
    origin: NexxusRequestOrigin | null
  ): void {
    if (!(error instanceof NexxusException && error.terminal)) {
      throw error;
    }

    this.giveUp(payload, position, outcomes, 'invalid', error.message, error, origin);
  }

  /** A record failed for good: logged, with `cause`, and settled with what its client is told. */
  private giveUp(
    payload: NexxusWriterPayload,
    position: number,
    outcomes: NexxusWriterOutcomes,
    reason: NexxusRequestFailureReason,
    message: string,
    cause: unknown,
    origin: NexxusRequestOrigin | null
  ): void {
    const record: NexxusWriterLoggedRecord = payload.data[position]!;

    NexxusWriterWorker.logger.error(
      `Giving up on model with ID: "${record.id}" for appId: "${record.appId}": ${cause instanceof Error ? cause.message : String(cause)}`,
      { ...NexxusWriterWorker.logContext(record, origin), reason },
      NexxusWriterWorker.loggerLabel
    );

    outcomes.set(position, { status: 'failed', reason, message });
  }

  /** The places in `data` of the records not settled yet. */
  private static pending(payload: NexxusWriterPayload, outcomes: NexxusWriterOutcomes): Array<number> {
    const positions: Array<number> = [];

    for (let position = 0; position < payload.data.length; position++) {
      if (!outcomes.has(position)) {
        positions.push(position);
      }
    }

    return positions;
  }

  /** The application a message's records belong to: all of a request's records do. */
  private static appOf(payload: NexxusWriterPayload): NexxusApplication {
    const appId = payload.data[0]?.appId;
    const app = appId === undefined ? undefined : NexxusWriterWorker.loadedApps.get(appId);

    if (!app) {
      throw new UnknownApplicationException(`App not found for ${payload.event}: appId=${appId}`);
    }

    return app;
  }

  /** What a record's log lines carry. */
  private static logContext(record: NexxusWriterLoggedRecord, origin: NexxusRequestOrigin | null): Record<string, unknown> {
    return {
      appId: record.appId,
      modelId: record.id,
      modelType: record.type,
      requestId: origin?.requestId
    };
  }

  /**
   * Run a field-cache mutation best-effort: the authoritative DB write has
   * already succeeded, so a Redis failure here is logged and swallowed rather
   * than failing the message (which would redeliver and re-run the DB write).
   */
  private async safeFieldCacheOp(op: () => Promise<void>, context: string): Promise<void> {
    try {
      await op();
    } catch (e) {
      NexxusWriterWorker.logger.warn(
        `Field cache op failed (${context}) — non-fatal: ${(e as Error).message}`,
        NexxusWriterWorker.loggerLabel
      );
    }
  }
}
