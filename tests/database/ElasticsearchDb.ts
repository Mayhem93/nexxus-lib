import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  NexxusApplication,
  NexxusUser,
  NexxusSetting,
  NexxusAppModel,
  NexxusJsonPatch,
  NexxusFilterQuery,
} from '@mayhem93/nexxus-core-lib';
import { errors } from '@elastic/elasticsearch';
import { NexxusElasticsearchDb, NexxusDatabaseItemsFailedException } from '@mayhem93/nexxus-database-lib';
import { makeDb, logger } from './helpers';
import { state, resetEs } from './esFake';

const dbs: NexxusElasticsearchDb[] = [];
const db = () => { const d = makeDb(); dbs.push(d); return d; };
const client = (d: NexxusElasticsearchDb) => (d as unknown as { client: any }).client;

beforeEach(() => resetEs());
afterEach(async () => {
  for (const d of dbs) await d.disconnect().catch(() => {});
  dbs.length = 0;
});

// --- model + patch builders -------------------------------------------------
const appModel = (over: Record<string, unknown> = {}) =>
  NexxusAppModel.fromStorage({ id: 'r1', appId: 'app1', type: 'runs', ...over } as never);

const application = () => new NexxusApplication({ id: 'app1', type: 'application', signingSecret: 's', name: 'App', schema: { runs: { fields: { note: { type: 'string' } } } } } as never);
const setting = () => new NexxusSetting({ id: 'pipeline', value: '{}' } as never);
const user = () => new NexxusUser({ appId: 'app1', username: 'u', authProviders: ['local'], devices: [], userType: 'default' } as never);

/** A validated replace patch on `runs.title` (app-model). */
const runPatch = () => {
  const p = new NexxusJsonPatch({ op: 'replace', path: ['title'], value: ['hello'], metadata: { type: 'runs', id: 'r1', appId: 'app1' } });

  p.validate({ title: { type: 'string' } } as never);

  return p;
};

/** The same kind of patch, on another record. */
const titlePatch = (id: string) => {
  const p = new NexxusJsonPatch({ op: 'replace', path: ['title'], value: ['x'], metadata: { type: 'runs', id, appId: 'app1' } });

  p.validate({ title: { type: 'string' } } as never);

  return p;
};

const filter = (query: Record<string, unknown>) =>
  new NexxusFilterQuery(query as never, { status: { type: 'string', filterable: true }, count: { type: 'int', filterable: true }, tags: { type: 'array', arrayType: 'string', filterable: true } } as never);

describe('NexxusElasticsearchDb construction', () => {
  it('throws when the logger service is not a NexxusBaseLogger', () => {
    const services = { configManager: { getConfig: () => ({ host: 'h', port: 9200, user: 'u', password: 'p' }) }, logger: {} };

    expect(() => new NexxusElasticsearchDb(services as never)).toThrow(/Logger service is not properly initialized/);
  });
});

describe('NexxusElasticsearchDb connection state machine', () => {
  it('marks connected and emits connect on the first successful op', async () => {
    const d = db();
    let connected = false;

    d.on('connect', () => { connected = true; });
    await d.countItems({ type: 'application' });

    expect(connected).toBe(true);
  });

  it('marks disconnected and emits disconnect on a connection error', async () => {
    const d = db();
    let disconnected = false;

    d.on('disconnect', () => { disconnected = true; });
    await d.countItems({ type: 'application' }); // connect first

    vi.spyOn(client(d), 'count').mockRejectedValueOnce(new errors.ConnectionError('ES down'));
    await expect(d.countItems({ type: 'application' })).rejects.toThrow(/ES down/);

    expect(disconnected).toBe(true);
    expect(logger.has('warning', /connection error in countItems/)).toBe(true);
  });

  it('propagates a non-connection error without a disconnect', async () => {
    const d = db();
    let disconnected = false;

    await d.countItems({ type: 'application' });
    d.on('disconnect', () => { disconnected = true; });

    vi.spyOn(client(d), 'count').mockRejectedValueOnce(new Error('bad query'));
    await expect(d.countItems({ type: 'application' })).rejects.toThrow(/bad query/);

    expect(disconnected).toBe(false);
  });

  it('connect() resolves once ES answers the ping, disconnect() closes the client', async () => {
    const d = db();

    await d.connect();
    await d.disconnect();

    expect(state.calls.close).toBeGreaterThanOrEqual(1);
  });
});

describe('NexxusElasticsearchDb.createItems', () => {
  it('routes a builtin (application) to its index with wait_for', async () => {
    await db().createItems([application()]);

    const req = state.calls.bulk[0];

    expect(req.operations[0]).toEqual({ create: { _index: 'nxx-application', _id: 'app1' } });
    expect(req.refresh).toBe('wait_for');
  });

  it('routes an app model to its per-app index with refresh:false and back-fills the version', async () => {
    const model = appModel();

    state.bulkResult = { errors: false, items: [{ create: { _version: 7 } }] };
    await db().createItems([model]);

    const req = state.calls.bulk[0];

    expect(req.operations[0]).toEqual({ create: { _index: 'nxx-app-app1-runs', _id: 'r1' } });
    expect(req.refresh).toBe(false);
    expect((model.getData() as { version?: number }).version).toBe(7);
  });

  it('routes users and settings to the right indices', async () => {
    await db().createItems([user(), setting()]);

    const ops = state.calls.bulk[0].operations;

    expect(ops[0].create._index).toBe('nxx-app-app1-user');
    expect(ops[2].create._index).toBe('nxx-setting');
  });

  /**
   * `create` rather than `index`: Elasticsearch answers 409 for an id it
   * already stores instead of replacing the document. Retrying can't change
   * that, so the failure is terminal.
   */
  it('refuses an id that is already stored, terminal and flagged alreadyExists', async () => {
    state.bulkResult = {
      errors: true,
      items: [{ create: { status: 409, error: { type: 'version_conflict_engine_exception', reason: '[pipeline]: version conflict, document already exists (current version [1])' } } }],
    };

    const err = await db().createItems([setting()]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(err).toBeInstanceOf(NexxusDatabaseItemsFailedException);
    expect(err.alreadyExists).toBe(true);
    expect(err.terminal).toBe(true);
    expect(err.failures[0]).toMatchObject({ id: 'pipeline', alreadyExists: true, terminal: true });
  });

  it('throws on an unsupported model type', async () => {
    const bogus = { getData: () => ({ type: 'weird', id: 'x' }) };

    await expect(db().createItems([bogus as never])).rejects.toThrow(/Unsupported model type: weird/);
  });

  it('throws for an item it could not write — terminal when the data itself was refused', async () => {
    state.bulkResult = {
      errors: true,
      items: [{ create: { status: 400, error: { type: 'mapper_parsing_exception', reason: 'failed to parse field [count]' } } }],
    };

    const err = await db().createItems([application()]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(err).toBeInstanceOf(NexxusDatabaseItemsFailedException);
    expect(err.message).toBe('createItems failed for "app1" (mapper_parsing_exception: failed to parse field [count])');
    expect(err.terminal).toBe(true);
    expect(err.alreadyExists).toBe(false);
  });

  it('is not terminal when the database may take the same data later', async () => {
    state.bulkResult = {
      errors: true,
      items: [{ create: { status: 429, error: { type: 'cluster_block_exception', reason: 'index has read-only-allow-delete block' } } }],
    };

    const err = await db().createItems([application()]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(err.terminal).toBe(false);
  });

  it('writes the other items when one fails, setting their version', async () => {
    const refused = appModel({ id: 'r1' });
    const written = appModel({ id: 'r2' });

    state.bulkResult = {
      errors: true,
      items: [
        { create: { status: 400, error: { type: 'mapper_parsing_exception', reason: 'failed to parse field [count]' } } },
        { create: { status: 201, _version: 1 } },
      ],
    };

    const err = await db().createItems([ refused, written ]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(err.failures.map(f => f.id)).toEqual([ 'r1' ]);
    expect((written.getData() as { version?: number }).version).toBe(1);
    expect((refused.getData() as { version?: number }).version).toBeUndefined();
    expect(err.results).toEqual(new Map());
  });
});

describe('NexxusElasticsearchDb.searchItems', () => {
  it('maps hits to Application instances', async () => {
    state.searchResult = { hits: { hits: [{ _source: { id: 'app1', type: 'application', signingSecret: 's', name: 'A', schema: { runs: { fields: { n: { type: 'string' } } } } } }] } };

    const results = await db().searchItems({ type: 'application' });

    expect(results).toHaveLength(1);
    expect(results[0]).toBeInstanceOf(NexxusApplication);
  });

  it('hydrates app models via fromStorage, injecting the ES _version', async () => {
    state.searchResult = { hits: { hits: [{ _source: { id: 'r1', appId: 'app1', type: 'runs', title: 'x' }, _version: 4 }] } };

    const results = await db().searchItems({ type: 'runs', appId: 'app1' });

    expect(results[0]).toBeInstanceOf(NexxusAppModel);
    expect((results[0].getData() as { version?: number }).version).toBe(4);
  });

  it('force-refreshes the index before an app-model search when requested', async () => {
    await db().searchItems({ type: 'runs', appId: 'app1', databaseSpecific: { forceRefresh: true } });

    expect(state.calls.refresh[0]).toEqual({ index: 'nxx-app-app1-runs' });
  });

  it('constructs user and setting models from hits', async () => {
    state.searchResult = { hits: { hits: [{ _source: { appId: 'app1', type: 'user', username: 'u', authProviders: ['local'], devices: [], userType: 'default' } }] } };
    expect((await db().searchItems({ type: 'user', appId: 'app1' }))[0]).toBeInstanceOf(NexxusUser);

    resetEs();
    state.searchResult = { hits: { hits: [{ _source: { id: 'pipeline', type: 'setting', value: '{}' } }] } };
    expect((await db().searchItems({ type: 'setting' }))[0]).toBeInstanceOf(NexxusSetting);
  });
});

describe('NexxusElasticsearchDb.getItems', () => {
  it('answers every requested id: the model, or null when it does not exist', async () => {
    state.mget = () => ({
      docs: [
        { _id: 'app1', found: true, _source: { id: 'app1', type: 'application', signingSecret: 's', name: 'A', schema: { runs: { fields: { n: { type: 'string' } } } } } },
        { _id: 'missing', found: false },
      ],
    });

    // `unanswered` isn't in the response at all — as a SQL `WHERE id IN (…)` would leave it.
    const results = await db().getItems({ type: 'application', ids: ['app1', 'missing', 'unanswered'] });

    expect([ ...results.keys() ]).toEqual([ 'app1', 'missing', 'unanswered' ]);
    expect(results.get('app1')).toBeInstanceOf(NexxusApplication);
    expect(results.get('missing')).toBeNull();
    expect(results.get('unanswered')).toBeNull();
    expect(state.calls.mget[0].index).toBe('nxx-application');
  });

  it('throws for a document it could not read', async () => {
    state.mget = () => ({ docs: [{ _id: 'app1', error: { type: 'shard_not_available_exception', reason: 'no shard' } }] });

    const err = await db().getItems({ type: 'application', ids: ['app1'] }).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(err).toBeInstanceOf(NexxusDatabaseItemsFailedException);
    expect(err.message).toBe('getItems failed for "app1" (shard_not_available_exception: no shard)');
    expect(err.terminal).toBe(false);
  });

  it('reports the documents it could read alongside one it could not', async () => {
    state.mget = () => ({
      docs: [
        { _id: 'app1', error: { type: 'shard_not_available_exception', reason: 'no shard' } },
        { _id: 'app2', found: true, _source: { id: 'app2', type: 'application', signingSecret: 's', name: 'B', schema: { runs: { fields: { n: { type: 'string' } } } } } },
        { _id: 'missing', found: false },
      ],
    });

    const err = await db().getItems({ type: 'application', ids: ['app1', 'app2', 'missing'] }).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect([ ...err.results.keys() ]).toEqual([ 'app2', 'missing' ]);
    expect(err.results.get('app2')).toBeInstanceOf(NexxusApplication);
    expect(err.results.get('missing')).toBeNull();
  });

  it('reports a document as missing when its model has no index yet', async () => {
    state.mget = () => ({ docs: [{ _id: 'r1', error: { type: 'index_not_found_exception', reason: 'no such index' } }] });

    expect((await db().getItems({ type: 'runs', ids: ['r1'], appId: 'app1' })).get('r1')).toBeNull();
  });

  it('routes a user get to the per-app user index and constructs a NexxusUser', async () => {
    state.mget = () => ({ docs: [{ _id: 'u1', found: true, _source: { appId: 'app1', type: 'user', username: 'u', authProviders: ['local'], devices: [], userType: 'default' } }] });

    const results = await db().getItems({ type: 'user', ids: ['u1'], appId: 'app1' });

    expect(state.calls.mget[0].index).toBe('nxx-app-app1-user');
    expect(results.get('u1')).toBeInstanceOf(NexxusUser);
  });

  it('requires an appId for user and app-model gets', async () => {
    await expect(db().getItems({ type: 'user', ids: ['u1'] })).rejects.toThrow(/App ID is required/);
    await expect(db().getItems({ type: 'runs', ids: ['r1'] })).rejects.toThrow(/App ID is required/);
  });

  it('reports every id as missing when the whole index is absent (a 404)', async () => {
    const d = db();

    vi.spyOn(client(d), 'mget').mockRejectedValueOnce(new errors.ResponseError({ statusCode: 404, warnings: [], meta: {} as never, body: {} }));

    expect(await d.getItems({ type: 'runs', ids: ['r1'], appId: 'app1' })).toEqual(new Map([ [ 'r1', null ] ]));
  });
});

describe('NexxusElasticsearchDb.updateItems', () => {
  it('uses wait_for for built-in updates (regression: was always refresh:false)', async () => {
    const p = new NexxusJsonPatch({ op: 'replace', path: ['name'], value: ['New'], metadata: { type: 'application', id: 'app1', appId: 'app1' } });

    p.validate({ name: { type: 'string' } } as never);
    await db().updateItems([p]);

    expect(state.calls.bulk[0].refresh).toBe('wait_for');
  });

  it('uses refresh:false for app-model updates', async () => {
    await db().updateItems([runPatch()]);

    expect(state.calls.bulk[0].refresh).toBe(false);
  });

  it('compiles a replace into a painless script targeting the right doc', async () => {
    await db().updateItems([runPatch()]);

    const ops = state.calls.bulk[0].operations;

    expect(ops[0]).toEqual({ update: { _index: 'nxx-app-app1-runs', _id: 'r1', retry_on_conflict: 3 } });
    expect(ops[1].script.source).toBe('ctx._source.title = params.value0');
    expect(ops[1].script.params).toEqual({ value0: 'hello' });
  });

  it('compiles append/prepend/decr into the right painless fragments', async () => {
    const mk = (op: string, path: string[], value: unknown[], schema: Record<string, unknown>) => {
      const p = new NexxusJsonPatch({ op: op as never, path, value, metadata: { type: 'runs', id: 'r1', appId: 'app1' } });

      p.validate(schema as never);

      return p;
    };

    await db().updateItems([
      mk('append', ['tags'], ['x'], { tags: { type: 'array', arrayType: 'string' } }),
      mk('prepend', ['tags'], ['y'], { tags: { type: 'array', arrayType: 'string' } }),
      mk('decr', ['count'], [2], { count: { type: 'int' } }),
    ]);

    const src = state.calls.bulk[0].operations[1].script.source;

    expect(src).toContain('ctx._source.tags.add(params.');
    expect(src).toContain('ctx._source.tags.add(0, params.');
    expect(src).toContain('ctx._source.count -= params.');
  });

  it('starts incr and decr from 0 on a missing field, the value passed only as a param', async () => {
    const p1 = new NexxusJsonPatch({ op: 'incr', path: ['count'], value: [7], metadata: { type: 'runs', id: 'r1', appId: 'app1' } });
    const p2 = new NexxusJsonPatch({ op: 'decr', path: ['down'], value: [2], metadata: { type: 'runs', id: 'r1', appId: 'app1' } });

    p1.validate({ count: { type: 'int' } } as never);
    p2.validate({ down: { type: 'int' } } as never);
    await db().updateItems([p1, p2]);

    const script = state.calls.bulk[0].operations[1].script;

    expect(script.source).toBe([
      'if (ctx._source.count == null) { ctx._source.count = 0; } ctx._source.count += params.value0',
      'if (ctx._source.down == null) { ctx._source.down = 0; } ctx._source.down -= params.value1'
    ].join(';\n'));
    expect(script.params).toEqual({ value0: 7, value1: 2 });
  });

  it('compiles remove by index and by value into unbraced lines that skip a missing field', async () => {
    const p = new NexxusJsonPatch({ op: 'remove', path: ['items', 'tags'], value: [{ i: 1 }, { v: 'x' }], metadata: { type: 'runs', id: 'r1', appId: 'app1' } });

    p.validate({
      items: { type: 'array', arrayType: 'object', properties: { name: { type: 'string' } } },
      tags: { type: 'array', arrayType: 'string' }
    } as never);
    await db().updateItems([p]);

    const script = state.calls.bulk[0].operations[1].script;

    // Painless refuses the joining `;` after a braced block, so these must stay unbraced.
    expect(script.source).toBe([
      'if (ctx._source.items != null && params.value0.i < ctx._source.items.size()) ctx._source.items.remove((int) params.value0.i)',
      'if (ctx._source.tags != null) ctx._source.tags.removeIf(item -> item == params.value1.v)'
    ].join(';\n'));
    expect(script.params).toEqual({ value0: { i: 1 }, value1: { v: 'x' } });
  });

  it('merges multiple patches on the same doc into one update action', async () => {
    const p1 = new NexxusJsonPatch({ op: 'replace', path: ['title'], value: ['a'], metadata: { type: 'runs', id: 'r1', appId: 'app1' } });
    const p2 = new NexxusJsonPatch({ op: 'incr', path: ['count'], value: [1], metadata: { type: 'runs', id: 'r1', appId: 'app1' } });

    p1.validate({ title: { type: 'string' } } as never);
    p2.validate({ count: { type: 'int' } } as never);

    await db().updateItems([p1, p2]);

    // one update action (two operations: header + body), not two
    expect(state.calls.bulk[0].operations).toHaveLength(2);
    expect(state.calls.bulk[0].operations[1].script.source).toContain('ctx._source.title = params.value0');
    expect(state.calls.bulk[0].operations[1].script.source).toContain('ctx._source.count += params.value1');
  });

  it('reports each updated document by id: its id, version and returned fields', async () => {
    state.bulkResult = { items: [{ update: { status: 200, _id: 'r1', _version: 9, get: { _source: { title: 'hello' } } } }] };

    const result = await db().updateItems([runPatch()]);

    expect(result).toEqual(new Map([ [ 'r1', { id: 'r1', title: 'hello', version: 9 } ] ]));
  });

  it('reports a document that does not exist as null', async () => {
    state.bulkResult = { errors: true, items: [{ update: { status: 404, _id: 'r1', error: { type: 'document_missing_exception' } } }] };

    expect(await db().updateItems([runPatch()])).toEqual(new Map([ [ 'r1', null ] ]));
  });

  it('throws for a document it could not update — terminal only when the update itself was refused', async () => {
    state.bulkResult = { errors: true, items: [{ update: { status: 400, _id: 'r1', error: { type: 'script_exception', reason: 'runtime error' } } }] };

    const refused = await db().updateItems([runPatch()]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(refused).toBeInstanceOf(NexxusDatabaseItemsFailedException);
    expect(refused.terminal).toBe(true);

    // A version conflict that outlasted `retry_on_conflict` may well pass later.
    state.bulkResult = { errors: true, items: [{ update: { status: 409, _id: 'r1', error: { type: 'version_conflict_engine_exception' } } }] };

    const conflicted = await db().updateItems([runPatch()]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(conflicted.terminal).toBe(false);
  });

  it('reports the other documents alongside one it could not update', async () => {
    state.bulkResult = {
      errors: true,
      items: [
        { update: { status: 200, _id: 'r1', _version: 4, get: { _source: { title: 'hello' } } } },
        { update: { status: 400, _id: 'r2', error: { type: 'script_exception', reason: 'runtime error' } } },
        { update: { status: 404, _id: 'r3', error: { type: 'document_missing_exception' } } },
      ],
    };

    const err = await db().updateItems([ runPatch(), titlePatch('r2'), titlePatch('r3') ]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(err.failures.map(f => f.id)).toEqual([ 'r2' ]);
    expect(err.results).toEqual(new Map<string, unknown>([ [ 'r1', { id: 'r1', title: 'hello', version: 4 } ], [ 'r3', null ] ]));
  });

  it('throws, terminal, when a patch has nothing it can apply', async () => {
    // A valid incr patch (int field), then corrupt the recorded field type so
    // updateItems' switch hits the "incr not supported for this type" branch and
    // emits no script line.
    const p = new NexxusJsonPatch({ op: 'incr', path: ['count'], value: [1], metadata: { type: 'runs', id: 'r1', appId: 'app1' } });

    p.validate({ count: { type: 'int' } } as never);
    (p.get().metadata as { pathFieldTypes: string[] }).pathFieldTypes = ['string'];

    const err = await db().updateItems([p]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(err).toBeInstanceOf(NexxusDatabaseItemsFailedException);
    expect(err.message).toBe('updateItems failed for "r1" (no supported operation to apply)');
    expect(err.terminal).toBe(true);
    expect(state.calls.bulk).toHaveLength(0);
  });

  it('updates the other documents when one has nothing it can apply', async () => {
    const p = new NexxusJsonPatch({ op: 'incr', path: ['count'], value: [1], metadata: { type: 'runs', id: 'r1', appId: 'app1' } });

    p.validate({ count: { type: 'int' } } as never);
    (p.get().metadata as { pathFieldTypes: string[] }).pathFieldTypes = ['string'];
    state.bulkResult = { items: [{ update: { status: 200, _id: 'r2', _version: 2, get: { _source: { title: 'x' } } } }] };

    const err = await db().updateItems([ p, titlePatch('r2') ]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(state.calls.bulk[0].operations).toHaveLength(2);
    expect(state.calls.bulk[0].operations[0].update._id).toBe('r2');
    expect(err.failures).toEqual([ { id: 'r1', reason: 'no supported operation to apply', terminal: true } ]);
    expect(err.results).toEqual(new Map([ [ 'r2', { id: 'r2', title: 'x', version: 2 } ] ]));
  });

  it('throws when a non-builtin patch is missing its appId', async () => {
    const p = new NexxusJsonPatch({ op: 'replace', path: ['title'], value: ['x'], metadata: { type: 'runs', id: 'r1', appId: 'app1' } });

    p.validate({ title: { type: 'string' } } as never);
    (p.get().metadata as { appId?: string }).appId = undefined; // simulate a missing appId at the DB layer

    await expect(db().updateItems([p])).rejects.toThrow(/App ID is required/);
  });
});

describe('NexxusElasticsearchDb.deleteItems + countItems', () => {
  it('routes deletes to the right indices', async () => {
    await db().deleteItems([application(), setting(), user(), appModel()]);

    const ops = state.calls.bulk[0].operations;

    expect(ops[0]).toEqual({ delete: { _index: 'nxx-application', _id: 'app1' } });
    expect(ops[1]).toEqual({ delete: { _index: 'nxx-setting', _id: 'pipeline' } });
    expect(ops[2].delete._index).toBe('nxx-app-app1-user');
    expect(ops[3]).toEqual({ delete: { _index: 'nxx-app-app1-runs', _id: 'r1' } });
  });

  it('reports each item deleted, or null when it was already gone, reading nothing it was not asked for', async () => {
    state.bulkResult = { items: [{ delete: { status: 200, result: 'deleted' } }, { delete: { status: 404, result: 'not_found' } }] };

    const results = await db().deleteItems([ appModel({ id: 'r1' }), appModel({ id: 'r2' }) ]);

    expect(results).toEqual(new Map<string, unknown>([ [ 'r1', { id: 'r1' } ], [ 'r2', null ] ]));
    expect(state.calls.mget).toHaveLength(0);
  });

  it('reads the fields asked for just before deleting', async () => {
    state.mget = () => ({ docs: [{ _id: 'r1', found: true, _source: { userId: 'owner-1' } }] });
    state.bulkResult = { items: [{ delete: { status: 200, result: 'deleted' } }] };

    const results = await db().deleteItems([ appModel() ], { returnFields: new Set([ 'userId' ]) });

    expect(state.calls.mget[0]).toMatchObject({ docs: [{ _index: 'nxx-app-app1-runs', _id: 'r1' }], _source: [ 'userId' ] });
    expect(results.get('r1')).toEqual({ id: 'r1', userId: 'owner-1' });
  });

  it('deletes nothing when the fields asked for cannot be read', async () => {
    state.mget = () => ({ docs: [{ _id: 'r1', error: { type: 'shard_not_available_exception' } }] });

    const err = await db().deleteItems([ appModel() ], { returnFields: new Set([ 'userId' ]) }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NexxusDatabaseItemsFailedException);
    expect(state.calls.bulk).toHaveLength(0);
  });

  it('deletes the other items when one item\'s fields cannot be read, and reports them', async () => {
    state.mget = () => ({
      docs: [
        { _id: 'r1', error: { type: 'shard_not_available_exception' } },
        { _id: 'r2', found: true, _source: { userId: 'owner-2' } },
      ],
    });
    state.bulkResult = { items: [{ delete: { status: 200, result: 'deleted' } }] };

    const err = await db().deleteItems([ appModel({ id: 'r1' }), appModel({ id: 'r2' }) ], { returnFields: new Set([ 'userId' ]) })
      .catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(state.calls.bulk[0].operations).toEqual([ { delete: { _index: 'nxx-app-app1-runs', _id: 'r2' } } ]);
    expect(err.failures.map(f => f.id)).toEqual([ 'r1' ]);
    expect(err.results).toEqual(new Map([ [ 'r2', { id: 'r2', userId: 'owner-2' } ] ]));
  });

  it('throws for an item it could not delete', async () => {
    state.bulkResult = { errors: true, items: [{ delete: { status: 503, error: { type: 'unavailable_shards_exception' } } }] };

    const err = await db().deleteItems([ appModel() ]).catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(err.message).toBe('deleteItems failed for "r1" (unavailable_shards_exception)');
    expect(err.terminal).toBe(false);
  });

  it('reports the other items alongside one it could not delete', async () => {
    state.bulkResult = {
      errors: true,
      items: [
        { delete: { status: 200, result: 'deleted' } },
        { delete: { status: 503, error: { type: 'unavailable_shards_exception' } } },
        { delete: { status: 404, result: 'not_found' } },
      ],
    };

    const err = await db().deleteItems([ appModel({ id: 'r1' }), appModel({ id: 'r2' }), appModel({ id: 'r3' }) ])
      .catch((e: unknown) => e) as NexxusDatabaseItemsFailedException;

    expect(err.failures.map(f => f.id)).toEqual([ 'r2' ]);
    expect(err.results).toEqual(new Map<string, unknown>([ [ 'r1', { id: 'r1' } ], [ 'r3', null ] ]));
  });

  it('countItems returns the ES count', async () => {
    state.countResult = { count: 12 };

    expect(await db().countItems({ type: 'application' })).toBe(12);
  });
});

describe('NexxusElasticsearchDb.buildQuery + filter DSL', () => {
  it('throws when an app-scoped search is missing its appId', async () => {
    await expect(db().searchItems({ type: 'runs' })).rejects.toThrow(/App ID is required/);
  });

  it('defaults paging + sort and match_all when no filter is given', async () => {
    await db().searchItems({ type: 'application' });

    const req = state.calls.search[0];

    expect(req).toMatchObject({ index: 'nxx-application', from: 0, size: 100, query: { match_all: {} }, sort: { updatedAt: { order: 'desc' } } });
  });

  /** Built-ins have no version, and a count has no hits to put one on. */
  it('asks for each hit\'s version on app-model searches only', async () => {
    await db().searchItems({ type: 'runs', appId: 'app1' });
    await db().searchItems({ type: 'application' });
    await db().searchItems({ type: 'user', appId: 'app1' });
    await db().countItems({ type: 'runs', appId: 'app1' });

    expect(state.calls.search[0].version).toBe(true);
    expect(state.calls.search[1].version).toBe(false);
    expect(state.calls.search[2].version).toBe(false);
    expect(state.calls.count[0]).not.toHaveProperty('version');
  });

  it('translates each operator to the right ES query clause', async () => {
    await db().countItems({ type: 'runs', appId: 'app1', filter: filter({ status: 'active' }) });
    expect(state.calls.count[0].query).toEqual({ bool: { must: [{ term: { status: 'active' } }] } });

    await db().countItems({ type: 'runs', appId: 'app1', filter: filter({ count: { gt: 5 } }) });
    expect(state.calls.count[1].query.bool.must[0]).toEqual({ range: { count: { gt: 5 } } });

    await db().countItems({ type: 'runs', appId: 'app1', filter: filter({ status: { ne: 'x' } }) });
    expect(state.calls.count[2].query.bool.must[0]).toEqual({ bool: { must_not: { term: { status: 'x' } } } });

    await db().countItems({ type: 'runs', appId: 'app1', filter: filter({ tags: { in: ['a', 'b'] } }) });
    expect(state.calls.count[3].query.bool.must[0]).toEqual({ terms: { tags: ['a', 'b'] } });
  });

  it('nests a $or as a should clause with minimum_should_match', async () => {
    await db().countItems({ type: 'runs', appId: 'app1', filter: filter({ $or: [{ status: 'a' }, { status: 'b' }] }) });

    const or = state.calls.count[0].query.bool.must[0].bool;

    expect(or.minimum_should_match).toBe(1);
    expect(or.should).toEqual([{ term: { status: 'a' } }, { term: { status: 'b' } }]);
  });

  it('handles a $and containing a nested $or', async () => {
    await db().countItems({
      type: 'runs',
      appId: 'app1',
      filter: filter({ $and: [{ status: 'a' }, { $or: [{ count: { gt: 1 } }, { count: { lt: 5 } }] }] }),
    });

    const outer = state.calls.count[0].query.bool.must[0].bool; // the $and bool
    const inner = outer.must.find((c: any) => c.bool?.should)?.bool; // the nested $or

    expect(outer.must).toContainEqual({ term: { status: 'a' } });
    expect(inner.should).toEqual([{ range: { count: { gt: 1 } } }, { range: { count: { lt: 5 } } }]);
  });
});

describe('NexxusElasticsearchDb.getStats', () => {
  it('assembles a cluster + indices snapshot', async () => {
    state.health = { cluster_name: 'nxx-cluster', status: 'green', number_of_nodes: 3 };
    state.catIndices = [{ index: 'nxx-application', 'docs.count': '5', 'store.size': '1024', health: 'green' }];

    const stats = await db().getStats();

    expect(stats).toEqual({
      id: 'nxx-cluster',
      connected: true,
      clusterName: 'nxx-cluster',
      clusterStatus: 'green',
      numberOfNodes: 3,
      indices: [{ name: 'nxx-application', docCount: 5, sizeBytes: 1024, health: 'green' }],
    });
  });

  it('returns disconnected when the cluster call throws', async () => {
    const d = db();

    client(d).cluster.health.mockRejectedValueOnce(new errors.ConnectionError('unreachable'));

    expect(await d.getStats()).toEqual({ id: 'unknown', connected: false });
  });
});
