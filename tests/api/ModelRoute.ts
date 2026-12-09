import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  NexxusToken, NexxusAppModel, NexxusAclManager, NexxusAclRole, DEFAULT_ACL_ROLE_ID,
  type INexxusAclRole, type NexxusAclStatement, type NexxusApplication,
} from '@mayhem93/nexxus-core-lib';
import { NexxusModelFieldCache } from '@mayhem93/nexxus-redis';

import ModelRoute from '../../src/api/src/lib/routes/Model';

import {
  installApiStatics, seedApp, makeApp, makeAuthApp, dbState, mqState, setApiConfig,
  startTestServer, type TestServer,
} from './harness';
import { installFakeRedis } from '../redis/helpers';

const USER = {
  id: 'u1', username: 'ann', userType: 'default',
  authProviders: [ 'local' ], appId: 'app1',
} as never;

const SCHEMA = {
  runs: {
    fields: {
      note:     { type: 'string', required: false, filterable: true },
      distance: { type: 'int', required: false, filterable: true },
      owner:    { type: 'string', required: false, filterable: true, acl: true },
      tags:     { type: 'array', arrayType: 'string', required: false },
    },
  },
  pings:   { transient: true, fields: { note: { type: 'string', required: false } } },
  reports: { subscribable: false, fields: { note: { type: 'string', required: false } } },
};

let server: TestServer;
let app: NexxusApplication;

const APP_ONLY: Record<string, string> = { 'nxx-app-id': 'app1' };

function as(user: unknown = USER): Record<string, string> {
  return {
    'nxx-app-id': 'app1',
    authorization: `Bearer ${NexxusToken.issue(app, { appId: 'app1', deviceId: 'd1', user: user as never })}`,
  };
}

const send = (method: string, path: string, body: unknown, headers: Record<string, string> = APP_ONLY) =>
  server.request(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const stored = (props: Record<string, unknown>): NexxusAppModel =>
  new NexxusAppModel({ appId: 'app1', ...props } as never, null);

async function serve(application: NexxusApplication): Promise<void> {
  app = seedApp(application);
  server = await startTestServer(expressApp => { new ModelRoute(expressApp); });
}

/** An ACL-enabled app whose `default` user type resolves to `statements`. */
function aclApp(statements: NexxusAclStatement[]): NexxusApplication {
  const application = makeAuthApp({
    schema: SCHEMA,
    auth: { strategies: { local: {} }, userDetailSchema: { default: {} }, acl: true },
  });

  application.setRoleManagers([ new NexxusAclManager(new NexxusAclRole({
    id: DEFAULT_ACL_ROLE_ID, type: 'acl', appId: 'app1', statements: JSON.stringify(statements),
  } as INexxusAclRole)) ]);

  return application;
}

const ALLOW_OWN: NexxusAclStatement[] = [ {
  effect: 'Allow', action: [ '*' ], resource: [ 'runs' ],
  condition: { StringEquals: { userId: [ '$nxx:userId' ] } },
} ];

const create = (items: unknown, headers: Record<string, string> = APP_ONLY) => send('POST', '/model', { items }, headers);
const update = (items: unknown, headers: Record<string, string> = APP_ONLY) => send('PUT', '/model', { items }, headers);
const remove = (items: unknown, headers: Record<string, string> = APP_ONLY) => send('DELETE', '/model', { items }, headers);

/** An update patch replacing `note`. */
const noteTo = (value: string) => ({ op: 'replace', path: [ 'note' ], value: [ value ] });

/** What a read of the transient model `pings` is refused with. */
const PINGS_NOT_STORED = 'Model "pings" is transient and isn\'t stored — subscribe to it (POST /subscription) instead';

describe('POST /model — create', () => {
  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('publishes the items to the writer in one message, in order, and answers 202', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await create([ { type: 'runs', note: 'first run', distance: 5 }, { type: 'runs', note: 'second run' } ]);

    expect(res.status).toBe(202);
    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0]).toMatchObject({
      queue: 'writer',
      message: {
        event: 'model_created',
        data: [
          { type: 'runs', note: 'first run', distance: 5, appId: 'app1' },
          { type: 'runs', note: 'second run', appId: 'app1' },
        ],
      },
    });
  });

  it('takes items of different models', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await create([ { type: 'runs', note: 'x' }, { type: 'reports', note: 'y' } ]);

    expect(res.status).toBe(202);
    expect(mqState.published[0]!.message.data.map((record: { type: string }) => record.type)).toEqual([ 'runs', 'reports' ]);
  });

  it('answers 503 when the broker does not confirm the write, rather than a 202', async () => {
    await serve(makeApp({ schema: SCHEMA }));
    mqState.publishImpl = () => { throw new Error('message nacked'); };

    const res = await create([ { type: 'runs', note: 'first run' } ]);

    expect(res.status).toBe(503);
    expect(res.body.error).toBe('ServiceUnavailableException');
  });

  it('stamps the creating user as the owner of every item', async () => {
    await serve(makeAuthApp({ schema: SCHEMA }));

    await create([ { type: 'runs', note: 'x' }, { type: 'runs', note: 'y' } ], as());

    expect(mqState.published[0]!.message.data.map((record: { userId: string }) => record.userId)).toEqual([ 'u1', 'u1' ]);
  });

  /**
   * Transient models are notification-shaped — they exist only long enough to
   * fan out. Publishing straight to the transport manager skips the database
   * write and the writer's re-validate hop.
   */
  it('routes transient models to the transport manager instead of the writer, in one message', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    await create([ { type: 'pings', note: 'a' }, { type: 'pings', note: 'b' } ]);

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0]).toMatchObject({ queue: 'transport-manager', message: { data: [ { note: 'a' }, { note: 'b' } ] } });
  });

  it('refuses transient and stored models in the same request', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await create([ { type: 'runs', note: 'x' }, { type: 'pings', note: 'y' } ]);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: 'InvalidParametersException',
      message: 'Transient and stored models can\'t be created in the same request',
    });
    expect(mqState.published).toHaveLength(0);
  });

  it.each([ 'ghost', 'constructor' ])('404s the model "%s", which the application does not have, naming the item', async type => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await create([ { type: 'runs', note: 'x' }, { type } ]);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: 'ModelNotFoundException',
      message: `items[1]: Model "${type}" not found in schema for the application "app1"`,
    });
    expect(mqState.published).toHaveLength(0);
  });

  it('rejects a field the model schema does not declare, naming the item', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await create([ { type: 'runs', note: 'x' }, { type: 'runs', undeclared: 'x' } ]);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('InvalidParametersException');
    expect(res.body.message).toMatch(/^items\[1\]: Invalid model data: /);
    expect(mqState.published).toHaveLength(0);
  });

  it('rejects a value of the wrong type', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await create([ { type: 'runs', distance: 'far' } ]);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('InvalidParametersException');
    expect(mqState.published).toHaveLength(0);
  });

  it('rejects a string its field\'s enum does not list, naming the item', async () => {
    await serve(makeApp({ schema: { runs: { fields: { status: { type: 'string', required: false, enum: [ 'open', 'closed' ] } } } } }));

    const res = await create([ { type: 'runs', status: 'open' }, { type: 'runs', status: 'lost' } ]);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: 'InvalidParametersException',
      message: 'items[1]: Invalid model data: Expected one of "open", "closed" at path "status"',
    });
    expect(mqState.published).toHaveLength(0);
  });

  /**
   * Nexxus sets its own fields on a new record — the id, the timestamps, the
   * version, the application and the owner — so an item naming any of them is
   * refused rather than having it overwritten.
   */
  it.each([ 'id', 'createdAt', 'updatedAt', 'version', 'appId', 'userId' ])('rejects an item that sets "%s"', async field => {
    await serve(makeAuthApp({ schema: SCHEMA }));

    const res = await create([ { type: 'runs', note: 'x', [field]: 'v' } ], as());

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('InvalidParametersException');
    expect(res.body.message).toBe(`items[0]: Field(s) "${field}" are set by Nexxus and can't be sent`);
    expect(mqState.published).toHaveLength(0);
  });

  it('403s when no role allows creating, naming the item', async () => {
    await serve(aclApp([ { effect: 'Allow', action: [ 'create' ], resource: [ 'runs' ] } ]));

    const res = await create([ { type: 'runs', note: 'x' }, { type: 'reports', note: 'y' } ], as());

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'AccessDeniedException', message: 'items[1]: Access denied' });
    expect(mqState.published).toHaveLength(0);
  });

  /**
   * Ownership comes from the token alone: an item naming an owner is refused,
   * which is also why the row check below always passes for a role that may
   * only create what it owns.
   */
  it('refuses a client-supplied userId rather than taking it as the owner', async () => {
    await serve(makeAuthApp({ schema: SCHEMA }));

    const res = await create([ { type: 'runs', note: 'x', userId: 'someone-else' } ], as());

    expect(res.status).toBe(400);
    expect(mqState.published).toHaveLength(0);
  });

  it('row-checks the objects it is about to create', async () => {
    await serve(aclApp(ALLOW_OWN));

    const res = await create([ { type: 'runs', note: 'x' }, { type: 'runs', note: 'y' } ], as());

    expect(res.status).toBe(202);
    expect(mqState.published[0]!.message.data[1].userId).toBe('u1');
  });
});

describe('GET /model/:id', () => {
  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('returns the object', async () => {
    await serve(makeApp({ schema: SCHEMA }));
    dbState.getItemsResult = [ stored({ id: 'm1', type: 'runs', note: 'hi' }) ];

    const res = await server.request('/model/m1?type=runs', { headers: APP_ONLY });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: 'm1', note: 'hi' });
  });

  it('requires the type query parameter', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await server.request('/model/m1', { headers: APP_ONLY });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/"type" is required/);
  });

  it('404s an unknown model type and a missing object', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    expect((await server.request('/model/m1?type=ghost', { headers: APP_ONLY })).status).toBe(404);
    expect((await server.request('/model/m1?type=constructor', { headers: APP_ONLY })).status).toBe(404);

    dbState.getItemsResult = [];
    expect((await server.request('/model/m1?type=runs', { headers: APP_ONLY })).status).toBe(404);
  });

  it('400s a transient model, without reading the database', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await server.request('/model/m1?type=pings', { headers: APP_ONLY });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'InvalidParametersException', message: PINGS_NOT_STORED });
    expect(dbState.getItemsCalls).toHaveLength(0);
  });

  it('403s an object that fails the row condition', async () => {
    await serve(aclApp(ALLOW_OWN));
    dbState.getItemsResult = [ stored({ id: 'm1', type: 'runs', userId: 'someone-else' }) ];

    const res = await server.request('/model/m1?type=runs', { headers: as() });

    expect(res.status).toBe(403);
    // The body must not reveal that the object exists.
    expect(res.body.message).toBe('Access denied');
  });

  it('returns an object that satisfies the row condition', async () => {
    await serve(aclApp(ALLOW_OWN));
    dbState.getItemsResult = [ stored({ id: 'm1', type: 'runs', userId: 'u1' }) ];

    expect((await server.request('/model/m1?type=runs', { headers: as() })).status).toBe(200);
  });
});

describe('PUT /model — update', () => {
  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('publishes the items to the writer in one message, each with its patches in order', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await update([
      { id: 'm1', type: 'runs', patches: [ noteTo('edited'), { op: 'incr', path: [ 'distance' ], value: [ 2 ] } ] },
      { id: 'r1', type: 'reports', patches: [ noteTo('done') ] },
    ]);

    expect(res.status).toBe(202);
    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0]).toMatchObject({ queue: 'writer', message: { event: 'model_updated' } });
    // Each record named once, with its patches.
    expect(mqState.published[0]!.message.data).toEqual([
      { id: 'm1', type: 'runs', appId: 'app1', patches: [ noteTo('edited'), { op: 'incr', path: [ 'distance' ], value: [ 2 ] } ] },
      { id: 'r1', type: 'reports', appId: 'app1', patches: [ noteTo('done') ] },
    ]);
  });

  it('publishes a remove patch with its values as sent', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await update([ { id: 'm1', type: 'runs', patches: [ { op: 'remove', path: [ 'tags', 'tags' ], value: [ { v: 'old' }, { i: 0 } ] } ] } ]);

    expect(res.status).toBe(202);
    expect(mqState.published[0]!.message.data[0].patches[0]).toEqual({
      op: 'remove', path: [ 'tags', 'tags' ], value: [ { v: 'old' }, { i: 0 } ],
    });
  });

  it('rejects a patch the model schema does not allow, naming it', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await update([
      { id: 'm1', type: 'runs', patches: [ noteTo('x') ] },
      { id: 'm2', type: 'runs', patches: [ noteTo('y'), { op: 'replace', path: [ 'ghost' ], value: [ 'x' ] } ] },
    ]);

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('items[1].patches[1]: Invalid JSON Patch: Path "ghost" does not exist in model "runs"');
    expect(mqState.published).toHaveLength(0);
  });

  it.each([ 'id', 'createdAt', 'updatedAt', 'appId', 'userId', 'type', 'version' ])(
    'rejects a patch on "%s", which Nexxus sets, naming the patch', async field => {
      await serve(makeAuthApp({ schema: SCHEMA }));

      const res = await update([ { id: 'm1', type: 'runs', patches: [ noteTo('x'), { op: 'replace', path: [ field ], value: [ 'v' ] } ] } ], as());

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: 'InvalidParametersException',
        message: `items[0].patches[1]: Field(s) "${field}" are set by Nexxus and can't be patched`,
      });
      expect(mqState.published).toHaveLength(0);
    });

  it('names each field Nexxus sets in a patch, on an application without authentication too', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await update([ { id: 'm1', type: 'runs', patches: [ { op: 'replace', path: [ 'note', 'updatedAt', 'userId' ], value: [ 'x', 1, 'u2' ] } ] } ]);

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('items[0].patches[0]: Field(s) "updatedAt", "userId" are set by Nexxus and can\'t be patched');
    expect(mqState.published).toHaveLength(0);
  });

  it('patches a nested field named like one Nexxus sets', async () => {
    await serve(makeApp({ schema: { runs: { fields: { meta: { type: 'object', required: false, properties: { userId: { type: 'string', required: false } } } } } } }));

    const res = await update([ { id: 'm1', type: 'runs', patches: [ { op: 'replace', path: [ 'meta.userId' ], value: [ 'someone' ] } ] } ]);

    expect(res.status).toBe(202);
  });

  it('400s a patch it cannot construct', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    for (const [ patch, reason ] of [
      [ { op: 'move', path: [ 'note' ], value: [ 'x' ] }, 'Unsupported JSON Patch operation: move' ],
      [ { op: 'replace', path: [ 'note', 'distance' ], value: [ 'x' ] }, 'Path and value arrays must have the same length' ],
      [ { op: 'replace', path: [ 5 ], value: [ 'x' ] }, 'Patch paths must be strings' ],
    ]) {
      const res = await update([ { id: 'm1', type: 'runs', patches: [ patch ] } ]);

      expect(res.status).toBe(400);
      expect(res.body.message).toBe(`items[0].patches[0]: Invalid JSON Patch: ${reason}`);
    }

    expect(mqState.published).toHaveLength(0);
  });

  it('requires each item to carry a list of patches', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    for (const patches of [ undefined, [], noteTo('x') ]) {
      const res = await update([ { id: 'm1', type: 'runs', patches } ]);

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('items[0]: "patches" must be a non-empty array');
    }

    const res = await update([ { id: 'm1', type: 'runs', patches: [ noteTo('x'), 'note' ] } ]);

    expect(res.body.message).toBe('items[0]: patches[1] must be an object');
  });

  it('404s a model the schema does not declare, naming the item', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await update([ { id: 'm1', type: 'runs', patches: [ noteTo('x') ] }, { id: 'm2', type: 'ghost', patches: [ noteTo('x') ] } ]);

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('items[1]: Model "ghost" not found in schema for the application "app1"');
    expect(mqState.published).toHaveLength(0);
  });

  it('refuses to update a transient model', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await update([ { id: 'p1', type: 'pings', patches: [ noteTo('x') ] } ]);

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('items[0]: Model "pings" is transient (create-only) and cannot be updated');
  });

  it('403s an item whose model no role allows updating, naming it', async () => {
    await serve(aclApp([ { effect: 'Allow', action: [ 'update' ], resource: [ 'runs' ] } ]));

    const res = await update([ { id: 'm1', type: 'runs', patches: [ noteTo('x') ] }, { id: 'r1', type: 'reports', patches: [ noteTo('x') ] } ], as());

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'AccessDeniedException', message: 'items[1]: Access denied' });
    expect(mqState.published).toHaveLength(0);
  });

  /**
   * A write is row-checked against the objects' CURRENT attributes, loaded
   * through the field cache rather than a full read.
   */
  it('403s an object owned by someone else, naming it, without reading the database', async () => {
    await serve(aclApp(ALLOW_OWN));
    await new NexxusModelFieldCache('m1', { userId: 'u1' }).save();
    await new NexxusModelFieldCache('m2', { userId: 'someone-else' }).save();

    const res = await update([ { id: 'm1', type: 'runs', patches: [ noteTo('x') ] }, { id: 'm2', type: 'runs', patches: [ noteTo('x') ] } ], as());

    expect(res.status).toBe(403);
    // Its place in the request tells the client nothing it didn't send.
    expect(res.body).toEqual({ error: 'AccessDeniedException', message: 'items[1]: Access denied' });
    expect(dbState.getItemsCalls).toHaveLength(0);
    expect(mqState.published).toHaveLength(0);
  });

  it('reads the objects the field cache misses from the database, one call per model', async () => {
    await serve(aclApp([ { ...ALLOW_OWN[0]!, resource: [ 'runs', 'reports' ] } ]));
    await new NexxusModelFieldCache('m1', { userId: 'u1' }).save();
    dbState.getItemsResult = [
      stored({ id: 'm2', type: 'runs', userId: 'u1' }),
      stored({ id: 'r1', type: 'reports', userId: 'u1' }),
      stored({ id: 'm3', type: 'runs', userId: 'u1' }),
    ];

    const res = await update([
      { id: 'm1', type: 'runs', patches: [ noteTo('x') ] },
      { id: 'm2', type: 'runs', patches: [ noteTo('x') ] },
      { id: 'r1', type: 'reports', patches: [ noteTo('x') ] },
      { id: 'm3', type: 'runs', patches: [ noteTo('x') ] },
    ], as());

    expect(res.status).toBe(202);
    expect(dbState.getItemsCalls).toEqual([
      { ids: [ 'm2', 'm3' ], type: 'runs', appId: 'app1' },
      { ids: [ 'r1' ], type: 'reports', appId: 'app1' },
    ]);
  });

  it('403s when the object does not exist at all', async () => {
    await serve(aclApp(ALLOW_OWN));
    dbState.getItemsResult = [];

    const res = await update([ { id: 'm1', type: 'runs', patches: [ noteTo('x') ] } ], as());

    // A 403 rather than a 404 — under a row constraint, "does not exist" and
    // "you may not see it" must be indistinguishable.
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('items[0]: Access denied');
  });
});

describe('DELETE /model', () => {
  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('publishes the items to the writer in one message', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await remove([ { id: 'm1', type: 'runs' }, { id: 'r1', type: 'reports' } ]);

    expect(res.status).toBe(202);
    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0]).toMatchObject({
      queue: 'writer',
      message: { event: 'model_deleted', data: [ { id: 'm1', type: 'runs', appId: 'app1' }, { id: 'r1', type: 'reports', appId: 'app1' } ] },
    });
  });

  it('404s a model the schema does not declare, naming the item', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await remove([ { id: 'm1', type: 'ghost' } ]);

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('items[0]: Model "ghost" not found in schema for the application "app1"');
    expect(mqState.published).toHaveLength(0);
  });

  it('refuses to delete a transient model', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await remove([ { id: 'p1', type: 'pings' } ]);

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('items[0]: Model "pings" is transient (create-only) and cannot be deleted');
  });

  it('leaves the owner to the writer: a delete names no user', async () => {
    await serve(makeAuthApp({ schema: SCHEMA }));

    await remove([ { id: 'm1', type: 'runs' } ], as());

    // Whoever asks for a delete needn't own the record. The writer reads the
    // stored owner back and puts it on the event subscribers get.
    expect(mqState.published[0]!.message.data[0]).not.toHaveProperty('userId');
  });

  it('403s an object owned by someone else, naming it', async () => {
    await serve(aclApp(ALLOW_OWN));
    await new NexxusModelFieldCache('m1', { userId: 'u1' }).save();
    await new NexxusModelFieldCache('m2', { userId: 'someone-else' }).save();

    const res = await remove([ { id: 'm1', type: 'runs' }, { id: 'm2', type: 'runs' } ], as());

    expect(res.status).toBe(403);
    expect(res.body.message).toBe('items[1]: Access denied');
    expect(mqState.published).toHaveLength(0);
  });
});

describe('Model writes — the items list', () => {
  const ROUTES = [
    { route: 'POST /model', method: 'POST', unit: 'items', item: (i: number) => ({ type: 'runs', note: `run ${i}` }) },
    { route: 'PUT /model', method: 'PUT', unit: 'patches', item: (i: number) => ({ id: `m${i}`, type: 'runs', patches: [ noteTo('x') ] }) },
    { route: 'DELETE /model', method: 'DELETE', unit: 'items', item: (i: number) => ({ id: `m${i}`, type: 'runs' }) },
  ];
  /** The routes whose items name a stored record. */
  const BY_ID = ROUTES.slice(1);

  const items = (count: number, item: (i: number) => unknown) => Array.from({ length: count }, (_, i) => item(i));

  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it.each(ROUTES)('$route refuses a missing, empty or non-array items list', async ({ method }) => {
    await serve(makeApp({ schema: SCHEMA }));

    for (const body of [ {}, { items: [] }, { items: { type: 'runs' } } ]) {
      const res = await send(method, '/model', body);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'InvalidParametersException', message: '"items" must be a non-empty array' });
    }

    expect(mqState.published).toHaveLength(0);
  });

  it.each(ROUTES)('$route refuses an item that is not an object', async ({ method, item }) => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send(method, '/model', { items: [ item(0), 'runs' ] });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('items[1] must be an object');
  });

  it.each(ROUTES)('$route takes at most 20 $unit by default', async ({ method, unit, item }) => {
    await serve(makeApp({ schema: SCHEMA }));

    expect((await send(method, '/model', { items: items(20, item) })).status).toBe(202);

    const res = await send(method, '/model', { items: items(21, item) });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe(`A request takes at most 20 ${unit}, not 21`);
    expect(mqState.published).toHaveLength(1);
  });

  it.each(ROUTES)('$route takes at most maxBatchSize $unit', async ({ method, item }) => {
    setApiConfig({ maxBatchSize: 10 });
    await serve(makeApp({ schema: SCHEMA }));

    expect((await send(method, '/model', { items: items(10, item) })).status).toBe(202);
    expect((await send(method, '/model', { items: items(11, item) })).status).toBe(400);
  });

  it('counts the patches of an update, whatever the number of items', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const ten = Array.from({ length: 10 }, () => noteTo('x'));

    expect((await update([ { id: 'm1', type: 'runs', patches: ten }, { id: 'm2', type: 'runs', patches: ten } ])).status).toBe(202);

    const res = await update([ { id: 'm1', type: 'runs', patches: ten }, { id: 'm2', type: 'runs', patches: [ ...ten, noteTo('y') ] } ]);

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('A request takes at most 20 patches, not 21');
  });

  it.each(BY_ID)('$route refuses the same id twice', async ({ method, item }) => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send(method, '/model', { items: [ item(1), item(2), item(1) ] });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('items[2]: ID "m1" is already in items[0]');
    expect(mqState.published).toHaveLength(0);
  });

  it.each(BY_ID)('$route requires each item to name its record', async ({ method, item }) => {
    await serve(makeApp({ schema: SCHEMA }));

    for (const id of [ undefined, '', 42 ]) {
      const res = await send(method, '/model', { items: [ item(0), { ...item(1), id } ] });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('items[1]: "id" must be a non-empty string');
    }

    expect(mqState.published).toHaveLength(0);
  });
});

describe('Model writes — request ids', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  const WRITES = [
    { route: 'POST /model', method: 'POST', path: '/model', body: { items: [ { type: 'runs', note: 'x' } ] }, message: 'Model created successfully!' },
    {
      route: 'PUT /model', method: 'PUT', path: '/model',
      body: { items: [ { id: 'm1', type: 'runs', patches: [ noteTo('x') ] } ] }, message: 'Model updated successfully!',
    },
    { route: 'DELETE /model', method: 'DELETE', path: '/model', body: { items: [ { id: 'm1', type: 'runs' } ] }, message: 'Model deleted successfully!' },
  ];

  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it.each(WRITES)('$route answers 202 with the id it gave the request', async ({ method, path, body, message }) => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send(method, path, body);

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ message, requestId: expect.stringMatching(UUID) });
  });

  it.each(WRITES)('$route sends the request id, the token\'s device and the named connection as the origin', async ({ method, path, body }) => {
    await serve(makeAuthApp({ schema: SCHEMA }));

    const res = await send(method, path, body, { ...as(), 'nxx-connection-id': 'c1' });

    expect(mqState.published[0]!.message.origin).toBe(`${res.body.requestId}|d1|c1`);
  });

  it.each(WRITES)('$route sends an origin with no device or connection when the request names none', async ({ method, path, body }) => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send(method, path, body);

    expect(mqState.published[0]!.message.origin).toBe(`${res.body.requestId}||`);
  });

  it.each(WRITES)('$route rejects an nxx-connection-id that isn\'t a connection id', async ({ method, path, body }) => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send(method, path, body, { ...APP_ONLY, 'nxx-connection-id': 'c1|c2' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'InvalidParametersException', message: 'Invalid nxx-connection-id header' });
    expect(mqState.published).toHaveLength(0);
  });

  it('gives every request its own id', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const first = await create([ { type: 'runs', note: 'x' } ]);
    const second = await create([ { type: 'runs', note: 'x' } ]);

    expect(first.body.requestId).not.toBe(second.body.requestId);
  });

  it('sends the origin with a transient create too', async () => {
    await serve(makeAuthApp({ schema: SCHEMA }));

    const res = await create([ { type: 'pings', note: 'ping' } ], { ...as(), 'nxx-connection-id': 'c1' });

    expect(mqState.published[0]).toMatchObject({ queue: 'transport-manager', message: { origin: `${res.body.requestId}|d1|c1` } });
  });
});

describe('POST /model/:type/search', () => {
  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('returns the matching items', async () => {
    await serve(makeApp({ schema: SCHEMA }));
    dbState.searchResult = [ stored({ id: 'm1', type: 'runs', note: 'hi' }) ];

    const res = await send('POST', '/model/runs/search', {});

    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(1);
  });

  it('applies the application default limit', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    await send('POST', '/model/runs/search', {});

    expect(dbState.searchCalls[0]).toMatchObject({ limit: 10, offset: 0 });
  });

  it('rejects a limit above the application maximum', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send('POST', '/model/runs/search', { limit: 1000 });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/exceeds maximum allowed value \(100\)/);
  });

  it('rejects a non-positive limit and a negative offset', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    expect((await send('POST', '/model/runs/search', { limit: 0 })).status).toBe(400);
    expect((await send('POST', '/model/runs/search', { limit: 'ten' })).status).toBe(400);
    expect((await send('POST', '/model/runs/search', { offset: -1 })).status).toBe(400);
  });

  it('narrows the query by the ACL row constraint', async () => {
    await serve(aclApp(ALLOW_OWN));

    await send('POST', '/model/runs/search', { filter: { note: 'hi' } }, as());

    // The constraint is ANDed into the DB filter, so the search can never
    // return rows the principal may not read.
    const filter = dbState.searchCalls[0].filter;

    expect(filter.test({ note: 'hi', userId: 'u1' })).toBe(true);
    expect(filter.test({ note: 'hi', userId: 'u2' })).toBe(false);
  });

  it.each([ 'ghost', 'constructor' ])('404s the model "%s", which the application does not have', async type => {
    await serve(makeApp({ schema: SCHEMA }));

    expect((await send('POST', `/model/${type}/search`, {})).status).toBe(404);
  });

  it('400s a transient model, without searching the database', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send('POST', '/model/pings/search', {});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'InvalidParametersException', message: PINGS_NOT_STORED });
    expect(dbState.searchCalls).toHaveLength(0);
  });
});

describe('POST /model/count', () => {
  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('returns the count', async () => {
    await serve(makeApp({ schema: SCHEMA }));
    dbState.countResult = 42;

    const res = await send('POST', '/model/count', { type: 'runs' });

    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(42);
  });

  it('counts with no filter when the body carries none', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    await send('POST', '/model/count', { type: 'runs' });

    expect(dbState.countCalls).toHaveLength(1);
    expect(dbState.countCalls[0].filter).toBeUndefined();
  });

  it.each([ 'ghost', 'constructor' ])('404s the model "%s", which the application does not have', async type => {
    await serve(makeApp({ schema: SCHEMA }));

    expect((await send('POST', '/model/count', { type })).status).toBe(404);
  });

  it('400s a transient model, without counting in the database', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send('POST', '/model/count', { type: 'pings' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'InvalidParametersException', message: PINGS_NOT_STORED });
    expect(dbState.countCalls).toHaveLength(0);
  });

  it('403s when no role allows counting', async () => {
    // `write` covers create/update/delete only. `read` would grant count —
    // count is one of the read actions, alongside get, search and subscribe.
    await serve(aclApp([ { effect: 'Allow', action: [ 'write' ], resource: [ 'runs' ] } ]));

    expect((await send('POST', '/model/count', { type: 'runs' }, as())).status).toBe(403);
  });

  it('is granted by the "read" action token', async () => {
    await serve(aclApp([ { effect: 'Allow', action: [ 'read' ], resource: [ 'runs' ] } ]));

    expect((await send('POST', '/model/count', { type: 'runs' }, as())).status).toBe(200);
  });

  it('folds userId into the count filter', async () => {
    await serve(makeAuthApp({ schema: SCHEMA }));
    dbState.countResult = 2;

    const res = await send('POST', '/model/count', { type: 'runs', userId: 'u1' }, as());

    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(2);
  });

  it('combines a filter and a userId', async () => {
    await serve(makeAuthApp({ schema: SCHEMA }));

    const res = await send('POST', '/model/count',
      { type: 'runs', userId: 'u1', filter: { note: 'hi' } }, as());

    expect(res.status).toBe(200);
  });

  /**
   * Count used to validate LESS than search, because it built its filter
   * through its own code path instead of the shared one. These three are the
   * checks it was missing.
   */
  it('rejects userId on an application without authentication', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send('POST', '/model/count', { type: 'runs', userId: 'u1' });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/cannot be used when authentication is disabled/);
  });

  it('rejects a non-string userId', async () => {
    await serve(makeAuthApp({ schema: SCHEMA }));

    expect((await send('POST', '/model/count', { type: 'runs', userId: 42 }, as())).status).toBe(400);
  });

  it('rejects a missing or non-string model type', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    for (const body of [ {}, { type: 42 } ]) {
      const res = await send('POST', '/model/count', body);

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Invalid model parameter/);
    }
  });

  /**
   * `id` is not part of count's contract — narrowing to one object makes a
   * count that can only be 0 or 1, which is `GET /model/:id` asked awkwardly.
   * The handler forwards `userId` and `filter` by name, so an invented `id`
   * never reaches the shared validator and can't quietly change the answer.
   */
  it('ignores an id a client invents rather than narrowing by it', async () => {
    await serve(makeAuthApp({ schema: SCHEMA }));
    dbState.countResult = 9;

    const res = await send('POST', '/model/count', { type: 'runs', id: 'm1' }, as());

    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(9);
    expect(dbState.countCalls[0].filter).toBeUndefined();
  });

  it('does not reject id together with userId, since id is not a count parameter', async () => {
    // Search rejects that pair as redundant. Count never sees the `id` at all,
    // so there is no pair to be redundant.
    await serve(makeAuthApp({ schema: SCHEMA }));

    expect((await send('POST', '/model/count', { type: 'runs', id: 'm1', userId: 'u1' }, as())).status).toBe(200);
  });

  it('restates a bad filter as a parameter error', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    const res = await send('POST', '/model/count', { type: 'runs', filter: { ghost: 'x' } });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Invalid filter parameter/);
  });

  /**
   * Count is gated at the ACTION level only — row conditions don't apply, per
   * the ACL design. A role restricted to its own rows still gets a full count.
   * Worth pinning because it differs from search, which IS row-narrowed.
   */
  it('does not narrow the count by the row constraint', async () => {
    await serve(aclApp(ALLOW_OWN));
    dbState.countResult = 7;

    const res = await send('POST', '/model/count', { type: 'runs' }, as());

    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(7);
  });
});

describe('ModelRoute — route matching', () => {
  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('matches /count as the literal route, not as an :id', async () => {
    // `POST /count` is registered BEFORE `POST /:type/search`, and `GET /:id`
    // would otherwise swallow it. Express matches in registration order, so
    // this ordering is load-bearing.
    await serve(makeApp({ schema: SCHEMA }));
    dbState.countResult = 3;

    expect((await send('POST', '/model/count', { type: 'runs' })).body.data.count).toBe(3);
  });

  it('requires the application header on every route', async () => {
    await serve(makeApp({ schema: SCHEMA }));

    for (const [ method, path ] of [ [ 'POST', '/model' ], [ 'POST', '/model/count' ], [ 'DELETE', '/model' ] ]) {
      expect((await send(method!, path!, { type: 'runs' }, {})).status).toBe(400);
    }
  });
});
