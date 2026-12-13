import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NexxusWriterWorker, NexxusBaseWorker, NexxusWorkerUnsupportedEventException } from '@mayhem93/nexxus-worker-lib';
import { NexxusApplication, NexxusAppModel, UnknownApplicationException, UnknownModelTypeException } from '@mayhem93/nexxus-core-lib';
import { NexxusDatabaseItemsFailedException } from '@mayhem93/nexxus-database-lib';
import { NexxusModelFieldCache } from '@mayhem93/nexxus-redis';
import { makeHarness, logger, dbState, mqState, resetWorkerStatics, type WorkerHarness } from './harness';

const workers: NexxusWriterWorker[] = [];
let h: WorkerHarness;

beforeEach(async () => {
  resetWorkerStatics(NexxusBaseWorker);
  h = await makeHarness();
});

afterEach(async () => {
  for (const w of workers) await w.close().catch(() => {});
  workers.length = 0;
});

/**
 * A Writer whose services count as up: never initialised here, it would
 * otherwise wait for them instead of giving up on a record on its last try.
 */
const writer = (): any => {
  const w = new NexxusWriterWorker(h.services);

  Object.defineProperty(w, 'isAvailable', { get: () => true, configurable: true });
  workers.push(w);

  return w;
};

/* --- fixtures --------------------------------------------------------- */
const SCHEMA = {
  runs: {
    fields: {
      title: { type: 'string' },
      count: { type: 'int', filterable: true },
      owner: { type: 'string', acl: true },
    },
  },
  logs: {
    fields: { line: { type: 'string' } },
    subscribable: false,
  },
};

const AUTH = { strategies: { local: {} }, userDetailSchema: { default: {} } };

/** Register an app in the worker's shared registry. `auth` gives it users; `acl` also turns on ACLs. */
const loadApp = (opts: { acl?: boolean; auth?: boolean } = {}): NexxusApplication => {
  const app = new NexxusApplication({
    id: 'app1', type: 'application', signingSecret: 's', name: 'A', schema: SCHEMA,
    ...(opts.acl ? { auth: { ...AUTH, acl: true } } : opts.auth ? { auth: AUTH } : {}),
  } as never);

  (NexxusBaseWorker as any).loadedApps.set('app1', app);

  return app;
};

/** A request sent by connection `c1` of device `d1`. */
const ORIGIN = 'req-1|d1|c1';

const TITLE_PATCH = { op: 'replace', path: [ 'title' ], value: [ 'new title' ] };

/** A `model_created` with the records `overs` tweak. */
const createdMany = (overs: Array<Record<string, unknown>>, origin = ORIGIN) => ({
  payload: {
    event: 'model_created',
    data: overs.map(over => ({ id: 'r1', appId: 'app1', type: 'runs', title: 'hello', ...over })),
    origin,
  },
});

const created = (over: Record<string, unknown> = {}, origin = ORIGIN) => createdMany([ over ], origin);

/** A `model_updated` with the records `overs` tweak, each with the title patch unless it names its own. */
const updatedMany = (overs: Array<Record<string, unknown>>, origin = ORIGIN) => ({
  payload: {
    event: 'model_updated',
    data: overs.map(over => ({ id: 'r1', type: 'runs', appId: 'app1', patches: [ TITLE_PATCH ], ...over })),
    origin,
  },
});

const updated = (patches?: any[], origin = ORIGIN) => updatedMany([ patches ? { patches } : {} ], origin);

/** A `model_deleted` with the records `overs` tweak. */
const deletedMany = (overs: Array<Record<string, unknown>>, origin = ORIGIN) => ({
  payload: { event: 'model_deleted', data: overs.map(over => ({ id: 'r1', appId: 'app1', type: 'runs', ...over })), origin },
});

const deleted = (over: Record<string, unknown> = {}, origin = ORIGIN) => deletedMany([ over ], origin);

/** The `request_failed` the Writer sends the Transport Manager when the whole request `ORIGIN` names failed alike. */
const requestFailed = (reason: string, message: string) => ({
  queue: 'transport-manager',
  message: { event: 'request_failed', origin: ORIGIN, reason, message },
});

/** The `request_failed` naming the items of the request `ORIGIN` names that failed. */
const itemsFailed = (items: Array<{ index: number; reason: string; message: string }>) => ({
  queue: 'transport-manager',
  message: { event: 'request_failed', origin: ORIGIN, items },
});

/** What went to the Transport Manager, other than `request_failed`. */
const passedOn = () => mqState.published.filter(p => p.message.event !== 'request_failed');

const RETRIES_EXHAUSTED = 'An unexpected error occurred while carrying out the request.';

/** The field-cache HASH for a model id, as stored in the in-memory redis. */
const cacheEntry = (id: string) =>
  h.redisClient.store.get(NexxusModelFieldCache.getKey(id)) as { value: Map<string, string> } | undefined;

const cachedFields = (id: string): Record<string, unknown> | undefined => {
  const e = cacheEntry(id);

  return e ? Object.fromEntries([...e.value].map(([k, v]) => [k, JSON.parse(v)])) : undefined;
};

describe('NexxusWriterWorker model_created', () => {
  it('validates, writes to the database and notifies the transport manager', async () => {
    loadApp();

    await writer().processMessage(created());

    const model = dbState.created[0][0];

    expect(model).toBeInstanceOf(NexxusAppModel);
    expect(model.getData()).toMatchObject({ id: 'r1', appId: 'app1', type: 'runs', title: 'hello' });

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].queue).toBe('transport-manager');
    expect(mqState.published[0].message.event).toBe('model_created');
    expect(mqState.published[0].message.data).toEqual([ expect.objectContaining({ id: 'r1', title: 'hello' }) ]);
    // Every record went through.
    expect(mqState.published[0].message).not.toHaveProperty('items');
  });

  it('throws when the app is not loaded', async () => {
    await expect(writer().processMessage(created())).rejects.toThrow(/App not found for model_created: appId=app1/);
  });

  it('fails a message for an app it never loaded as terminal, so it is dead-lettered without retries', async () => {
    const err = await writer().processMessage(created()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnknownApplicationException);
    expect((err as UnknownApplicationException).terminal).toBe(true);
  });

  it('fails a record that does not fit the schema: invalid, and dead-letters it', async () => {
    loadApp();

    await writer().processMessage(created({ title: 123 }));

    expect(dbState.created).toHaveLength(0);
    expect(mqState.published).toEqual([ requestFailed('invalid', expect.stringMatching(/Expected string/)) ]);
    expect(mqState.deadLettered).toEqual([ { queue: 'writer', message: created({ title: 123 }).payload } ]);
  });

  it('projects the ACL fields into the field cache when ACLs are on', async () => {
    loadApp({ acl: true });

    await writer().processMessage(created({ owner: 'u1', userId: 'u1' }));

    expect(cachedFields('r1')).toMatchObject({ id: 'r1', owner: 'u1', userId: 'u1' });
    expect(cachedFields('r1')).toHaveProperty('createdAt');
  });

  it('omits userId from the cache when the model has none', async () => {
    loadApp({ acl: true });

    await writer().processMessage(created({ owner: 'u1' }));

    expect(cachedFields('r1')).not.toHaveProperty('userId');
  });

  it('writes no cache entry when ACLs are off', async () => {
    loadApp();

    await writer().processMessage(created({ owner: 'u1' }));

    expect(cacheEntry('r1')).toBeUndefined();
  });

  it('treats a field-cache failure as non-fatal', async () => {
    loadApp({ acl: true });
    h.redisClient.hSet = async () => { throw new Error('redis down'); };

    await expect(writer().processMessage(created({ owner: 'u1' }))).resolves.toBeUndefined();
    expect(dbState.created).toHaveLength(1); // the DB write still stands
    expect(logger.has('warning', /Field cache op failed \(create cache for "r1"\) — non-fatal: redis down/)).toBe(true);
  });

  /**
   * The same message run a second time — redelivered after a dropped
   * message-queue connection, or retried after a write whose answer timed out.
   * The first run may have stopped before publishing, so the record as stored
   * is published, with its stored version and fields.
   */
  it('publishes the stored record when an earlier run of the message already wrote it', async () => {
    loadApp();
    dbState.existingIds = [ 'r1' ];
    dbState.stored = [ NexxusAppModel.fromStorage({ id: 'r1', appId: 'app1', type: 'runs', title: 'changed since', version: 2 } as never) ];

    await writer().processMessage(created());

    expect(dbState.created).toHaveLength(0);
    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.event).toBe('model_created');
    expect(mqState.published[0].message.data).toEqual([ expect.objectContaining({ id: 'r1', title: 'changed since', version: 2 }) ]);
    expect(logger.has('info', /was created by an earlier run; publishing the stored record/)).toBe(true);
  });

  it('mirrors the stored record into the field cache when ACLs are on', async () => {
    loadApp({ acl: true });
    dbState.existingIds = [ 'r1' ];
    dbState.stored = [ NexxusAppModel.fromStorage({ id: 'r1', appId: 'app1', type: 'runs', owner: 'u2', userId: 'u2', createdAt: 100 } as never) ];

    await writer().processMessage(created({ owner: 'u1', userId: 'u1' }));

    expect(cachedFields('r1')).toMatchObject({ id: 'r1', owner: 'u2', userId: 'u2', createdAt: 100 });
  });

  it('publishes nothing when the record an earlier run wrote has been deleted since', async () => {
    loadApp();
    dbState.existingIds = [ 'r1' ];

    await expect(writer().processMessage(created())).resolves.toBeUndefined();

    expect(mqState.published).toHaveLength(0);
    expect(logger.has('info', /was created by an earlier run and deleted since, nothing to notify/)).toBe(true);
  });

  it('fails a record the database refuses for good: invalid, and dead-letters it', async () => {
    loadApp();
    dbState.itemFailures = [ { id: 'r1', reason: 'mapper_parsing_exception: failed to parse field [count]', terminal: true } ];

    await writer().processMessage(created());

    expect(mqState.published).toEqual([ requestFailed('invalid', 'mapper_parsing_exception: failed to parse field [count]') ]);
    expect(mqState.deadLettered.map(d => d.message.data.map((r: any) => r.id))).toEqual([ [ 'r1' ] ]);
    expect(logger.has('error', /Giving up on model with ID: "r1" for appId: "app1": mapper_parsing_exception/)).toBe(true);
  });
});

describe('NexxusWriterWorker model_updated', () => {
  beforeEach(() => { dbState.updateResult = [{ id: 'r1', title: 'new title', count: 3 }]; });

  it('adds an implicit updatedAt patch and requests the filterable fields back', async () => {
    loadApp();

    await writer().processMessage(updated());

    const call = dbState.updateCalls[0];

    expect(call.patches).toHaveLength(2); // the caller's patch + the implicit updatedAt
    expect(call.patches[1].get().path).toEqual(['updatedAt']);
    expect([...call.options.returnFields]).toContain('count'); // filterable field
    expect([...call.options.returnFields]).not.toContain('userId'); // no users, so no owner
  });

  it('names the stored owner on the record passed on, not whoever sent the update', async () => {
    loadApp({ auth: true });
    dbState.updateResult = [{ id: 'r1', title: 'new title', count: 3, userId: 'owner-1', version: 4 }];

    await writer().processMessage(updated());

    expect([...dbState.updateCalls[0].options.returnFields]).toContain('userId');
    expect(mqState.published[0].message.data[0]).toMatchObject({ id: 'r1', userId: 'owner-1', version: 4 });
    // Named once, on the record; the partial model keeps the rest.
    expect(mqState.published[0].message.data[0].partialModel).toEqual({ title: 'new title', count: 3 });
  });

  it('never names a userId the incoming record carries', async () => {
    loadApp();

    // No users, so no owner to read back. An incoming `userId` could only name
    // whoever sent the update.
    await writer().processMessage(updatedMany([ { userId: 'actor-9' } ]));

    expect(mqState.published[0].message.data[0].userId).toBeUndefined();
  });

  it('passes the record on with its patches, the updatedAt one last, and the partial model', async () => {
    loadApp();

    await writer().processMessage(updated());

    expect(mqState.published[0].message).toEqual({
      event: 'model_updated',
      data: [ {
        id: 'r1', type: 'runs', appId: 'app1',
        patches: [ TITLE_PATCH, { op: 'replace', path: [ 'updatedAt' ], value: [ expect.any(Number) ] } ],
        partialModel: { title: 'new title', count: 3 },
      } ],
      origin: ORIGIN,
    });
  });

  it('throws when the record belongs to an app that is not loaded', async () => {
    await expect(writer().processMessage(updated())).rejects.toThrow(/App not found for model_updated: appId=app1/);
  });

  it('tells the connection that sent an update of a record that doesn\'t exist: not_found', async () => {
    loadApp();
    dbState.missingIds = [ 'r1' ];

    await writer().processMessage(updated());

    expect(logger.has('info', /"r1" for appId: "app1" not found, nothing to update/)).toBe(true);
    // No model_updated: there's nothing to tell subscribers about.
    expect(mqState.published).toEqual([ requestFailed('not_found', 'Model instance with ID "r1" not found') ]);
    // Nothing to replay, so nothing dead-lettered.
    expect(mqState.deadLettered).toHaveLength(0);
  });

  it('fails a patch the schema does not allow: invalid, before writing', async () => {
    loadApp();

    await writer().processMessage(updated([ { op: 'replace', path: [ 'nope' ], value: [ 1 ] } ]));

    expect(dbState.updateCalls).toHaveLength(0);
    expect(mqState.published).toEqual([ requestFailed('invalid', 'Path "nope" does not exist in model "runs"') ]);
  });

  /**
   * The API reads a cache entry as the record's whole projection. An update to
   * a record whose entry had expired used to recreate it with only the fields
   * it changed, and a row condition on any other field then denied updates and
   * deletes of the record.
   */
  it('caches the record\'s whole projection, as read back, when the patches touch an ACL field', async () => {
    loadApp({ acl: true });
    dbState.updateResult = [{ id: 'r1', createdAt: 100, userId: 'u1', owner: 'u2', count: 3, title: 'new title' }];

    // No entry for r1, as after its TTL ran out.
    expect(cacheEntry('r1')).toBeUndefined();

    await writer().processMessage(updated([ { op: 'replace', path: [ 'owner' ], value: [ 'u2' ] } ]));

    // count is filterable, not acl; title is neither.
    expect(cachedFields('r1')).toEqual({ id: 'r1', createdAt: 100, userId: 'u1', owner: 'u2' });
  });

  it('skips the cache when the patches touch no ACL field', async () => {
    loadApp({ acl: true });
    dbState.updateResult = [{ id: 'r1', title: 'new title' }];

    await writer().processMessage(updated());

    expect(cacheEntry('r1')).toBeUndefined();
  });

  it('requests the ACL fields back alongside the filterable ones', async () => {
    loadApp({ acl: true });

    await writer().processMessage(updated());

    expect([...dbState.updateCalls[0].options.returnFields]).toContain('owner');
  });
});

describe('NexxusWriterWorker model_deleted', () => {
  it('deletes from the database and notifies the transport manager', async () => {
    loadApp();

    await writer().processMessage(deleted());

    expect(dbState.deleted[0][0]).toBeInstanceOf(NexxusAppModel);
    expect(dbState.deleted[0][0].getData()).toMatchObject({ id: 'r1', appId: 'app1', type: 'runs' });
    expect(mqState.published[0].message).toMatchObject({ event: 'model_deleted', data: [ { id: 'r1' } ] });
  });

  it('reads the stored owner back on an app with users, and names it on the record', async () => {
    loadApp({ auth: true });
    dbState.deleteResult = [{ id: 'r1', userId: 'owner-1', count: 3 }];

    await writer().processMessage(deleted());

    expect([ ...dbState.deleteOptions[0].returnFields ]).toContain('userId');
    // The owner is named once, on the record; `partialModel` keeps the rest.
    expect(mqState.published[0].message.data).toEqual([ {
      id: 'r1', type: 'runs', appId: 'app1', userId: 'owner-1', partialModel: { count: 3 },
    } ]);
  });

  it('never names a userId the incoming delete carries', async () => {
    loadApp();

    // No users, so no owner to read back. An incoming `userId` could only name
    // whoever asked for the delete.
    await writer().processMessage(deleted({ userId: 'actor-9' }));

    expect(mqState.published[0].message.data[0].userId).toBeUndefined();
  });

  it('reads the filterable fields back, and no owner, on an app without users', async () => {
    loadApp();

    await writer().processMessage(deleted());

    // The universal fields too: a filter can always test them.
    expect([ ...dbState.deleteOptions[0].returnFields ].sort()).toEqual([ 'count', 'createdAt', 'id', 'updatedAt' ]);
    expect(mqState.published[0].message.data[0].userId).toBeUndefined();
  });

  /**
   * A delete used to carry only the record's identity, so a filtered
   * subscription on any other field was never told.
   */
  it('hands the Transport Manager the filterable fields as they were before the delete', async () => {
    loadApp();
    dbState.deleteResult = [{ id: 'r1', count: 3 }];

    await writer().processMessage(deleted());

    // Exactly what was read back, without the id: that's on the record.
    expect(mqState.published[0].message.data[0].partialModel).toEqual({ count: 3 });
  });

  it('reads nothing back for a model nobody can subscribe to', async () => {
    loadApp({ auth: true });

    await writer().processMessage(deleted({ type: 'logs' }));

    // Not even the owner: there's no channel to route the delete to.
    expect(dbState.deleteOptions[0]).toEqual({});
  });

  it('fails a delete of a model type the application does not declare: invalid, before deleting', async () => {
    loadApp();

    await writer().processMessage(deleted({ type: 'ghost' }));

    expect(dbState.deleted).toHaveLength(0);
    expect(mqState.published).toEqual([ requestFailed('invalid', 'Unknown app model type: ghost') ]);
    expect(mqState.deadLettered).toEqual([ { queue: 'writer', message: deleted({ type: 'ghost' }).payload } ]);
  });

  /**
   * Never stored, or already deleted by a delete that got there first. Either
   * way the request failed, so the client doesn't send it again.
   */
  it('tells the connection that sent a delete of a record that doesn\'t exist: not_found', async () => {
    loadApp({ auth: true });
    dbState.missingIds = [ 'r1' ];

    await writer().processMessage(deleted());

    expect(logger.has('info', /"r1" for appId: "app1" not found, nothing to delete/)).toBe(true);
    // No model_deleted: there's nothing to tell subscribers about.
    expect(mqState.published).toEqual([ requestFailed('not_found', 'Model instance with ID "r1" not found') ]);
  });

  it('does not re-validate the payload against the schema', async () => {
    loadApp();

    // `title` is the wrong type, but a delete only needs id/appId/type.
    await expect(writer().processMessage(deleted({ title: 123 }))).resolves.toBeUndefined();
    expect(dbState.deleted).toHaveLength(1);
  });

  it('throws when the app is not loaded', async () => {
    await expect(writer().processMessage(deleted())).rejects.toThrow(/App not found for model_deleted: appId=app1/);
  });

  it('removes the field cache entry when ACLs are on', async () => {
    loadApp({ acl: true });
    await new NexxusModelFieldCache('r1', { owner: 'u1' }).save();
    expect(cacheEntry('r1')).toBeDefined();

    await writer().processMessage(deleted());

    expect(cacheEntry('r1')).toBeUndefined();
  });

  it('treats a field-cache removal failure as non-fatal', async () => {
    loadApp({ acl: true });
    h.redisClient.unlink = async () => { throw new Error('redis down'); };

    await expect(writer().processMessage(deleted())).resolves.toBeUndefined();
    expect(logger.has('warning', /Field cache op failed \(delete cache for "r1"\)/)).toBe(true);
  });
});

describe('NexxusWriterWorker messages with several records', () => {
  beforeEach(() => {
    dbState.updateResult = [ { id: 'r1', title: 'new title' }, { id: 'r2', title: 'new title' }, { id: 'r3', title: 'new title' } ];
  });

  it('creates every record in one call, and passes them all on in one message', async () => {
    loadApp();

    await writer().processMessage(createdMany([ { id: 'r1' }, { id: 'r2' } ]));

    expect(dbState.created).toHaveLength(1);
    expect(dbState.created[0].map((m: NexxusAppModel) => m.getData().id)).toEqual([ 'r1', 'r2' ]);
    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.data.map((r: any) => r.id)).toEqual([ 'r1', 'r2' ]);
    expect(mqState.published[0].message).not.toHaveProperty('items');
  });

  it('updates every record in one call, each with its patches in order, then updatedAt', async () => {
    loadApp();

    await writer().processMessage(updatedMany([
      { id: 'r1', patches: [ TITLE_PATCH, { op: 'incr', path: [ 'count' ], value: [ 2 ] } ] },
      { id: 'r2' },
    ]));

    expect(dbState.updateCalls).toHaveLength(1);
    expect(dbState.updateCalls[0].patches.map((p: any) => [ p.get().metadata.id, p.get().path[0] ])).toEqual([
      [ 'r1', 'title' ], [ 'r1', 'count' ], [ 'r1', 'updatedAt' ],
      [ 'r2', 'title' ], [ 'r2', 'updatedAt' ],
    ]);
  });

  it('deletes every record in one call', async () => {
    loadApp();

    await writer().processMessage(deletedMany([ { id: 'r1' }, { id: 'r2' } ]));

    expect(dbState.deleted).toHaveLength(1);
    expect(dbState.deleted[0].map((m: NexxusAppModel) => m.getData().id)).toEqual([ 'r1', 'r2' ]);
  });

  it('passes on what went through, naming its items, and tells the connection what failed, item by item', async () => {
    loadApp();
    dbState.missingIds = [ 'r2' ];
    dbState.itemFailures = [ { id: 'r3', reason: 'script_exception: runtime error', terminal: true } ];

    await writer().processMessage(updatedMany([ { id: 'r1' }, { id: 'r2' }, { id: 'r3' } ]));

    expect(passedOn()).toHaveLength(1);
    expect(passedOn()[0].message.data.map((r: any) => r.id)).toEqual([ 'r1' ]);
    expect(passedOn()[0].message.items).toEqual([ 0 ]);
    expect(mqState.published.filter(p => p.message.event === 'request_failed')).toEqual([ itemsFailed([
      { index: 1, reason: 'not_found', message: 'Model instance with ID "r2" not found' },
      { index: 2, reason: 'invalid', message: 'script_exception: runtime error' },
    ]) ]);
    // The one that failed for good, alone; not the missing one.
    expect(mqState.deadLettered.map(d => d.message.data.map((r: any) => r.id))).toEqual([ [ 'r3' ] ]);
  });

  it('tells the connection the whole request failed, once, when every item failed alike', async () => {
    loadApp();

    await writer().processMessage(deletedMany([ { id: 'r1', type: 'ghost' }, { id: 'r2', type: 'ghost' } ]));

    expect(mqState.published).toEqual([ requestFailed('invalid', 'Unknown app model type: ghost') ]);
  });

  it('names each item when the failures differ, even if none went through', async () => {
    loadApp();
    dbState.missingIds = [ 'r1', 'r2' ];

    await writer().processMessage(updatedMany([ { id: 'r1' }, { id: 'r2' } ]));

    expect(mqState.published).toEqual([ itemsFailed([
      { index: 0, reason: 'not_found', message: 'Model instance with ID "r1" not found' },
      { index: 1, reason: 'not_found', message: 'Model instance with ID "r2" not found' },
    ]) ]);
  });

  it('tries again only the records that failed in a way worth retrying, and passes everything on once', async () => {
    loadApp();

    const w = writer();
    const msg = { ...updatedMany([ { id: 'r1' }, { id: 'r2' } ]), retriesLeft: 3 };

    dbState.itemFailures = [ { id: 'r2', reason: 'es_rejected_execution_exception', terminal: false } ];

    await expect(w.processMessage(msg)).rejects.toThrow(NexxusDatabaseItemsFailedException);
    expect(mqState.published).toHaveLength(0);

    dbState.itemFailures = [];
    msg.retriesLeft = 2;

    await w.processMessage(msg);

    // The second try wrote r2 alone: r1 was written by the first.
    expect(dbState.updateCalls[1].patches.map((p: any) => p.get().metadata.id)).toEqual([ 'r2', 'r2' ]);
    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.data.map((r: any) => r.id)).toEqual([ 'r1', 'r2' ]);
    expect(mqState.published[0].message).not.toHaveProperty('items');
  });

  it('fails what still fails on the last try with error, dead-letters it, and passes the rest on', async () => {
    loadApp();
    dbState.itemFailures = [ { id: 'r2', reason: 'es_rejected_execution_exception', terminal: false } ];

    await writer().processMessage({ ...updatedMany([ { id: 'r1' }, { id: 'r2' } ]), retriesLeft: 0 });

    expect(passedOn().map(p => [ p.message.data.map((r: any) => r.id), p.message.items ])).toEqual([ [ [ 'r1' ], [ 0 ] ] ]);
    expect(mqState.published.filter(p => p.message.event === 'request_failed')).toEqual([ itemsFailed([
      { index: 1, reason: 'error', message: RETRIES_EXHAUSTED },
    ]) ]);
    expect(mqState.deadLettered.map(d => d.message.data.map((r: any) => r.id))).toEqual([ [ 'r2' ] ]);
  });

  it('tries the whole call again when the database fails it, and fails every record with error on the last try', async () => {
    loadApp();
    h.db.updateItems = async () => { throw new Error('connect ECONNREFUSED'); };

    const w = writer();

    await expect(w.processMessage({ ...updated(), retriesLeft: 1 })).rejects.toThrow('connect ECONNREFUSED');

    await w.processMessage({ ...updated(), retriesLeft: 0 });

    expect(mqState.published).toEqual([ requestFailed('error', RETRIES_EXHAUSTED) ]);
  });

  it('waits for a service to come back instead of failing records on the last try', async () => {
    loadApp();
    h.db.updateItems = async () => { throw new Error('connect ECONNREFUSED'); };

    const w = writer();

    Object.defineProperty(w, 'isAvailable', { get: () => false });

    await expect(w.processMessage({ ...updated(), retriesLeft: 0 })).rejects.toThrow('connect ECONNREFUSED');
    expect(mqState.published).toHaveLength(0);
  });

  it('tries again when the failed records could not be dead-lettered, with nothing left to write', async () => {
    loadApp();
    dbState.itemFailures = [ { id: 'r2', reason: 'script_exception: runtime error', terminal: true } ];

    const w = writer();
    const msg = { ...updatedMany([ { id: 'r1' }, { id: 'r2' } ]), retriesLeft: 1 };

    vi.spyOn(h.mq, 'deadLetterMessage').mockRejectedValueOnce(new Error('broker down'));

    await expect(w.processMessage(msg)).rejects.toThrow('broker down');
    expect(mqState.published).toHaveLength(0);

    msg.retriesLeft = 0;
    await w.processMessage(msg);

    expect(dbState.updateCalls).toHaveLength(1);
    expect(mqState.deadLettered).toHaveLength(1);
    expect(mqState.published.map(p => p.message.event)).toEqual([ 'model_updated', 'request_failed' ]);
  });

  it('carries on when the failed records can\'t be dead-lettered on the last try, and logs it', async () => {
    loadApp();
    dbState.itemFailures = [ { id: 'r1', reason: 'script_exception: runtime error', terminal: true } ];
    vi.spyOn(h.mq, 'deadLetterMessage').mockRejectedValueOnce(new Error('broker down'));

    await writer().processMessage(updated());

    expect(mqState.published).toEqual([ requestFailed('invalid', 'script_exception: runtime error') ]);
    expect(logger.has('error', /Could not dead-letter the 1 record\(s\) given up on/)).toBe(true);
  });
});

describe('NexxusWriterWorker request origin', () => {
  beforeEach(() => { dbState.updateResult = [{ id: 'r1', title: 'new title', count: 3 }]; });

  it('passes each message\'s origin on to the Transport Manager', async () => {
    loadApp();

    await writer().processMessage(created());
    await writer().processMessage(updated());
    await writer().processMessage(deleted());

    expect(mqState.published.map(p => [ p.message.event, p.message.origin ])).toEqual([
      [ 'model_created', ORIGIN ],
      [ 'model_updated', ORIGIN ],
      [ 'model_deleted', ORIGIN ],
    ]);
  });

  it('names the request id in its log lines', async () => {
    loadApp();

    await writer().processMessage(created());

    expect(logger.entries.find(e => /Model created with ID: "r1"/.test(e.message))!.attributes)
      .toMatchObject({ requestId: 'req-1' });
  });

  it('tells nobody a request failed when it came without a connection', async () => {
    loadApp();
    dbState.missingIds = [ 'r1' ];

    await writer().processMessage(deleted({}, 'req-1|d1|'));
    await writer().processMessage(updated(undefined, 'req-1||'));

    expect(mqState.published).toHaveLength(0);
  });
});

describe('NexxusWriterWorker onDeadLetter', () => {
  it('tells the connection that sent a request that can\'t be carried out: invalid, with the error\'s message', async () => {
    await writer().onDeadLetter(created(), new UnknownModelTypeException('No model type "x"'), 'terminal');

    expect(mqState.published).toEqual([ requestFailed('invalid', 'No model type "x"') ]);
    expect(logger.has('info', /Request "req-1" failed: invalid/)).toBe(true);
  });

  it('tells it a request whose retries ran out failed: error, without the error itself', async () => {
    await writer().onDeadLetter(updated(), new Error('connect ECONNREFUSED 10.0.0.5:9200'), 'retries_exhausted');

    expect(mqState.published).toEqual([ requestFailed('error', RETRIES_EXHAUSTED) ]);
    expect(logger.has('info', /Request "req-1" failed: error/)).toBe(true);
  });

  it('passes on the records an earlier try wrote, and fails the rest', async () => {
    loadApp();
    dbState.updateResult = [ { id: 'r1', title: 'new title' } ];
    dbState.itemFailures = [ { id: 'r2', reason: 'es_rejected_execution_exception', terminal: false } ];

    const w = writer();
    const msg = { ...updatedMany([ { id: 'r1' }, { id: 'r2' } ]), retriesLeft: 3 };

    await expect(w.processMessage(msg)).rejects.toThrow(NexxusDatabaseItemsFailedException);
    await w.onDeadLetter(msg, new Error('boom'), 'retries_exhausted');

    expect(passedOn().map(p => [ p.message.data.map((r: any) => r.id), p.message.items ])).toEqual([ [ [ 'r1' ], [ 0 ] ] ]);
    expect(mqState.published.filter(p => p.message.event === 'request_failed')).toEqual([ itemsFailed([
      { index: 1, reason: 'error', message: RETRIES_EXHAUSTED },
    ]) ]);
    // The whole message is dead-lettered already: nothing more is.
    expect(mqState.deadLettered).toHaveLength(0);
  });

  it('tells nobody about a request that came without a connection, but logs it', async () => {
    await writer().onDeadLetter(deleted({}, 'req-1||'), new UnknownModelTypeException('No model type "x"'), 'terminal');

    expect(mqState.published).toHaveLength(0);
    expect(logger.has('info', /Request "req-1" failed: invalid/)).toBe(true);
  });

  it('does nothing for a message without a readable origin', async () => {
    const w = writer();

    await expect(w.onDeadLetter({ payload: { event: 'something_else' } }, new Error('x'), 'terminal')).resolves.toBeUndefined();
    await expect(w.onDeadLetter(created({}, 'not-an-origin'), new Error('x'), 'terminal')).resolves.toBeUndefined();

    expect(mqState.published).toHaveLength(0);
    expect(logger.has('info', /Request ".*" failed/)).toBe(false);
  });
});

describe('NexxusWriterWorker unknown events', () => {
  it('fails an event it does not handle with a terminal error, so it is dead-lettered', async () => {
    const err = await writer().processMessage({ payload: { event: 'something_else' } })
      .catch((e: unknown) => e) as NexxusWorkerUnsupportedEventException;

    expect(err).toBeInstanceOf(NexxusWorkerUnsupportedEventException);
    expect(err.terminal).toBe(true);
    expect(err.message).toBe('The Writer doesn\'t handle "something_else" events');
    expect(dbState.created).toHaveLength(0);
  });
});

describe('NexxusWriterWorker publish resilience', () => {
  it('logs a transport-manager publish failure as an error and swallows it (the DB write stands)', async () => {
    loadApp();
    vi.spyOn(h.mq, 'publishMessage').mockRejectedValueOnce(new Error('broker down'));

    await expect(writer().processMessage(created())).resolves.toBeUndefined();

    expect(dbState.created).toHaveLength(1);
    // An error, not a warning: the event it carried is lost.
    expect(logger.has('error', /Publish to "transport-manager" failed for event "model_created" ; non-fatal: broker down/)).toBe(true);
  });
});
