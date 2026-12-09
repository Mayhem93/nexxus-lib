import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NexxusToken, NexxusUser, authDetailKey, type INexxusUser, type NexxusApplication } from '@mayhem93/nexxus-core-lib';

import UserRoute from '../../src/api/src/lib/routes/User';
import NexxusLocalAuthStrategy from '../../src/api/src/lib/auth/LocalAuthStrategy';

import {
  installApiStatics, seedApp, makeApp, makeAuthApp, seedAuthStrategy, dbState,
  startTestServer, type TestServer,
} from './harness';
import { installFakeRedis } from '../redis/helpers';
import type { FakeRedis } from '../redis/fakeRedis';

const USER = {
  id: 'u1', username: 'ann', userType: 'default',
  authProviders: [ 'local' ], appId: 'app1',
} as never;

let server: TestServer;
let app: NexxusApplication;

const APP_ONLY = { 'nxx-app-id': 'app1' };

function as(user: unknown = USER, deviceId = 'd1'): Record<string, string> {
  return {
    'nxx-app-id': 'app1',
    authorization: `Bearer ${NexxusToken.issue(app, { appId: 'app1', deviceId, user: user as never })}`,
  };
}

const send = (method: string, path: string, body: unknown, headers: Record<string, string>) =>
  server.request(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const storedUser = (overrides: Partial<INexxusUser> = {}): NexxusUser => new NexxusUser({
  id: 'u1', type: 'user', appId: 'app1', username: 'ann', password: null,
  authProviders: [ 'local' ], devices: [], details: {}, userType: 'default', ...overrides,
} as INexxusUser);

/**
 * Stand the route up with a REAL local strategy registered the way
 * `setupAppAuthStrategies` would — `/user/register` reaches for it through
 * `NexxusApi.instance`, so a stub would test the stub.
 */
async function serve(application: NexxusApplication, withLocalStrategy = true): Promise<void> {
  app = seedApp(application);

  if (withLocalStrategy) {
    seedAuthStrategy('app1', 'local', new NexxusLocalAuthStrategy({}, app));
  }

  server = await startTestServer(expressApp => { new UserRoute(expressApp); });
}

describe('POST /user/register', () => {
  let redis: FakeRedis;

  beforeEach(() => {
    installApiStatics();
    redis = installFakeRedis();
    dbState.searchResult = [];
  });

  afterEach(async () => { await server.close(); });

  it('creates the account and returns a usable session', async () => {
    await serve(makeAuthApp());

    const res = await send('POST', '/user/register', { username: 'ann', password: 'hunter2' }, APP_ONLY);

    expect(res.status).toBe(200);
    // Finishes like a login rather than making the client turn straight around
    // and authenticate.
    expect(NexxusToken.verify(app, res.body.token).user).toMatchObject({ username: 'ann' });
    expect(res.body.device.id).toEqual(expect.any(String));
    expect(res.body.refreshToken).toMatch(new RegExp(`^${res.body.device.id}\\.`));
    expect(res.body.accountCreated).toBe(true);
  });

  it('answers the new account, and keeps its details out of the token', async () => {
    await serve(makeAuthApp({
      auth: { strategies: { local: {} }, userDetailSchema: { default: { age: { type: 'int', required: false } } } },
    }));

    const res = await send('POST', '/user/register', { username: 'ann', password: 'hunter2', age: 30 }, APP_ONLY);

    expect(res.body.user).toEqual({
      id: expect.any(String), username: 'ann', userType: 'default', authProviders: [ 'local' ], details: { age: 30 }, appId: 'app1',
    });
    expect(NexxusToken.verify(app, res.body.token).user).not.toHaveProperty('details');
  });

  it('stores the password hashed', async () => {
    await serve(makeAuthApp());

    await send('POST', '/user/register', { username: 'ann', password: 'hunter2' }, APP_ONLY);

    const stored = (dbState.created[0]![0] as NexxusUser).getData().password!;

    expect(stored).not.toBe('hunter2');
    expect(stored).toMatch(/^\$2[aby]\$/);
  });

  /**
   * `userType` is a request parameter, not a profile field. Left in the
   * rest-spread it rode into `details` and was persisted — a request parameter
   * stored as if it were part of someone's profile, and handed back by
   * `/user/me`.
   */
  it('keeps request parameters out of the stored profile', async () => {
    await serve(makeAuthApp({
      auth: { strategies: { local: {} }, userDetailSchema: { default: { age: { type: 'int', required: false } } } },
    }));

    await send('POST', '/user/register', {
      username: 'ann', password: 'hunter2', userType: 'default', age: 30,
    }, APP_ONLY);

    expect((dbState.created[0]![0] as NexxusUser).getData().details).toEqual({ age: 30 });
  });

  it('rejects a profile field the application never declared', async () => {
    await serve(makeAuthApp());

    const res = await send('POST', '/user/register', {
      username: 'ann', password: 'hunter2', favouriteColour: 'blue',
    }, APP_ONLY);

    // The schema is closed, so registration can't pollute the user index.
    expect(res.status).toBe(400);
    expect(dbState.created).toHaveLength(0);
  });

  it('refuses a caller-supplied auth namespace', async () => {
    await serve(makeAuthApp());

    const res = await send('POST', '/user/register', {
      username: 'ann', password: 'hunter2', [authDetailKey('google')]: { id: 'victims-google-id' },
    }, APP_ONLY);

    // Otherwise registration mints an account pre-linked to someone else's
    // provider identity.
    expect(res.status).toBe(400);
    expect(dbState.created).toHaveLength(0);
  });

  /**
   * Registration takes no `device` at all — an account created moments ago owns
   * none, so there is nothing to hint at. A client still sending one (JSON
   * carries no types, and older SDKs did) gets told, rather than having it
   * silently swallowed: `device` is not a declared detail, so the closed schema
   * refuses it like any other undeclared field.
   */
  it('rejects a device sent on registration', async () => {
    await serve(makeAuthApp());

    const res = await send('POST', '/user/register',
      { username: 'ann', password: 'p', device: { id: 'd1' } }, APP_ONLY);

    expect(res.status).toBe(400);
    expect(dbState.created).toHaveLength(0);
  });

  /**
   * The account's first device is created by registration itself, and its id is
   * written into `devices` by the same insert — not appended afterwards by a
   * patch, which is what left a window where the account existed with no device.
   */
  it('creates the first device and stores it on the user in one write', async () => {
    await serve(makeAuthApp());

    const res = await send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY);
    const stored = (dbState.created[0]![0] as NexxusUser).getData();

    expect(res.status).toBe(200);
    expect(stored.devices).toEqual([ res.body.device.id ]);
    // The device names the user, and the user names the device.
    expect(NexxusToken.verify(app, res.body.token).deviceId).toBe(res.body.device.id);
    // No follow-up patch appending the id.
    expect(dbState.updateCalls).toHaveLength(0);
  });

  it('saves the device only once the account exists', async () => {
    await serve(makeAuthApp());
    dbState.createImpl = () => { throw new Error('index unavailable'); };

    const res = await send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY);

    expect(res.status).toBe(500);
    // The account is written first, so a failed insert leaves no device behind.
    expect(redis.store.size).toBe(0);
  });

  /**
   * A client that never got its registration's response — or whose
   * registration failed after the account was written — sends it again. With
   * the account's own password, that signs in rather than being refused.
   */
  it('signs in when the username exists and the password is that account\'s', async () => {
    await serve(makeAuthApp());
    dbState.searchResult = [ storedUser({ password: await NexxusLocalAuthStrategy.hashPassword('p') }) ];

    const res = await send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY);

    expect(res.status).toBe(200);
    expect(res.body.accountCreated).toBe(false);
    expect(NexxusToken.verify(app, res.body.token).user).toMatchObject({ id: 'u1' });
    expect(dbState.created).toHaveLength(0);
    // A new device, recorded on the account like any sign-in's.
    expect(dbState.updateCalls[0]!.patches[0].get()).toMatchObject({
      op: 'append', path: [ 'devices' ], value: [ res.body.device.id ],
    });
  });

  it('ignores the profile sent when it signs in instead', async () => {
    await serve(makeAuthApp());
    dbState.searchResult = [ storedUser({ password: await NexxusLocalAuthStrategy.hashPassword('p') }) ];

    // Undeclared, which for a new account would be a 400.
    const res = await send('POST', '/user/register',
      { username: 'ann', password: 'p', favouriteColour: 'blue' }, APP_ONLY);

    expect(res.status).toBe(200);
    // Nothing written to the account but its new device.
    expect(dbState.updateCalls.flatMap(c => c.patches.map((p: any) => p.get().path[0])))
      .toEqual([ 'devices', 'updatedAt' ]);
  });

  /**
   * Both look the username up before either inserts, so without the username
   * lock both would create an account.
   */
  it('two registrations of the same username at once make one account, and the second signs in', async () => {
    await serve(makeAuthApp());
    // The search sees what was inserted, as Elasticsearch does once the insert's refresh lands.
    dbState.searchImpl = () => dbState.created.flat().filter((u: any) => u.getData().username === 'ann');

    const [ first, second ] = await Promise.all([
      send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY),
      send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY),
    ]);

    expect([ first.status, second.status ]).toEqual([ 200, 200 ]);
    expect([ first.body.accountCreated, second.body.accountCreated ].sort()).toEqual([ false, true ]);
    expect(dbState.created).toHaveLength(1);
  });

  it('409s a username already taken, when the password is not that account\'s', async () => {
    await serve(makeAuthApp());
    dbState.searchResult = [ storedUser({ password: await NexxusLocalAuthStrategy.hashPassword('another') }) ];

    const res = await send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('UserAlreadyExistsException');
  });

  it('409s an account created through an OAuth provider, whatever the password', async () => {
    await serve(makeAuthApp());
    // No password stored, so registering its email can't sign in to it.
    dbState.searchResult = [ storedUser({ password: null, authProviders: [ 'google' ] }) ];

    const res = await send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY);

    expect(res.status).toBe(409);
    expect(dbState.updateCalls).toHaveLength(0);
  });

  it('requires a username and a password', async () => {
    await serve(makeAuthApp());

    for (const body of [ {}, { username: 'ann' }, { password: 'p' }, { username: 42, password: 'p' } ]) {
      const res = await send('POST', '/user/register', body, APP_ONLY);

      expect(res.status).toBe(400);
    }
  });

  it('rejects a user type the application does not declare', async () => {
    await serve(makeAuthApp());

    const res = await send('POST', '/user/register',
      { username: 'ann', password: 'p', userType: 'admin' }, APP_ONLY);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Invalid user type "admin"/);
  });

  it('refuses on an application with no authentication', async () => {
    await serve(makeApp(), false);

    const res = await send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('InvalidAuthMethodException');
  });

  it('refuses when the application has auth but no local strategy', async () => {
    await serve(makeAuthApp({ auth: { strategies: { google: {} }, userDetailSchema: { default: {} } } }), false);

    const res = await send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Local authentication is not available/);
  });

  it('404s an unknown application', async () => {
    await serve(makeAuthApp());

    expect((await send('POST', '/user/register', { username: 'a', password: 'p' }, { 'nxx-app-id': 'ghost' })).status)
      .toBe(404);
  });

  it('needs no token — it is one of the endpoints that mints one', async () => {
    await serve(makeAuthApp());

    expect((await send('POST', '/user/register', { username: 'ann', password: 'p' }, APP_ONLY)).status).toBe(200);
  });
});

describe('GET /user/me', () => {
  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('returns the account as stored, read from the database', async () => {
    await serve(makeAuthApp());
    dbState.getItemsResult = [ storedUser({ details: { age: 30 } }) ];

    const res = await server.request('/user/me', { headers: as() });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: 'u1', username: 'ann', userType: 'default', authProviders: [ 'local' ], details: { age: 30 }, appId: 'app1',
    });
    expect(dbState.getItemsCalls).toEqual([ { ids: [ 'u1' ], type: 'user', appId: 'app1' } ]);
  });

  it('never exposes a password, or the reserved $ details', async () => {
    await serve(makeAuthApp());
    dbState.getItemsResult = [ storedUser({ password: 'hash', details: { age: 30, $auth_google: { id: 'g1' } } }) ];

    const res = await server.request('/user/me', { headers: as() });

    expect(res.body).not.toHaveProperty('password');
    expect(res.body.details).toEqual({ age: 30 });
  });

  it('404s when the account behind the token no longer exists', async () => {
    await serve(makeAuthApp());

    const res = await server.request('/user/me', { headers: as() });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'NotFoundException', message: 'User "u1" no longer exists' });
  });

  it('401s without a token', async () => {
    await serve(makeAuthApp());

    expect((await server.request('/user/me', { headers: APP_ONLY })).status).toBe(401);
  });

  it('400s a device-only token on an application without authentication', async () => {
    await serve(makeApp(), false);

    const res = await server.request('/user/me', { headers: APP_ONLY });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('InvalidAuthMethodException');
  });
});

describe('GET /user/profile/:userId', () => {
  /** Users have three details, and their user type makes two of them public. */
  const PROFILE_APP = {
    auth: {
      strategies: { local: {} },
      userTypes: { default: { public: [ 'displayName', 'city' ] } },
      userDetailSchema: {
        default: {
          displayName: { type: 'string', required: false },
          city: { type: 'string', required: false },
          phone: { type: 'string', required: false },
        },
      },
    },
  };

  const profileOf = (userId: string, headers = as()) => server.request(`/user/profile/${userId}`, { headers });

  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('shows a user\'s id and public details, and nothing else', async () => {
    await serve(makeAuthApp(PROFILE_APP));
    dbState.getItemsResult = [ storedUser({
      id: 'u2', username: 'bob', password: 'hash',
      details: { displayName: 'Bob', city: 'Oslo', phone: '555', $auth_google: { id: 'g1' } },
    }) ];

    const res = await profileOf('u2');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'u2', details: { displayName: 'Bob', city: 'Oslo' } });
    expect(dbState.getItemsCalls).toEqual([ { ids: [ 'u2' ], type: 'user', appId: 'app1' } ]);
  });

  it('leaves out the public details the user has not set', async () => {
    await serve(makeAuthApp(PROFILE_APP));
    dbState.getItemsResult = [ storedUser({ id: 'u2', details: { displayName: 'Bob', phone: '555' } }) ];

    expect((await profileOf('u2')).body).toEqual({ id: 'u2', details: { displayName: 'Bob' } });
  });

  it('shows no details for a user type with no public list', async () => {
    await serve(makeAuthApp({ auth: { ...PROFILE_APP.auth, userTypes: {} } }));
    dbState.getItemsResult = [ storedUser({ id: 'u2', details: { displayName: 'Bob' } }) ];

    expect((await profileOf('u2')).body).toEqual({ id: 'u2', details: {} });
  });

  it('shows the caller\'s own profile the same way', async () => {
    await serve(makeAuthApp(PROFILE_APP));
    dbState.getItemsResult = [ storedUser({ details: { displayName: 'Ann', phone: '555' } }) ];

    expect((await profileOf('u1')).body).toEqual({ id: 'u1', details: { displayName: 'Ann' } });
  });

  it('404s a user the application does not have', async () => {
    await serve(makeAuthApp(PROFILE_APP));

    const res = await profileOf('ghost');

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'NotFoundException', message: 'User "ghost" not found' });
  });

  it('401s without a token', async () => {
    await serve(makeAuthApp(PROFILE_APP));

    expect((await profileOf('u2', APP_ONLY)).status).toBe(401);
  });

  it('400s on an application without authentication', async () => {
    await serve(makeApp(), false);

    const res = await profileOf('u2', APP_ONLY);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('InvalidAuthMethodException');
  });
});

describe('PUT /user', () => {
  const patch = (patches: unknown, headers = as()) => send('PUT', '/user', { patches }, headers);

  /** An application whose users have an `age` and some `tags` in their details. */
  const DETAILS_APP = {
    auth: {
      strategies: { local: {} },
      userDetailSchema: { default: { age: { type: 'int', required: false }, tags: { type: 'array', arrayType: 'string', required: false } } },
    },
  };

  const ageTo = (age: number) => ({ op: 'replace', path: [ 'details.age' ], value: [ age ] });

  beforeEach(() => {
    installApiStatics();
    installFakeRedis();
  });

  afterEach(async () => { await server.close(); });

  it('applies the patches to the caller\'s own record, in order, as one write', async () => {
    await serve(makeAuthApp(DETAILS_APP));

    const res = await patch([ ageTo(31), { op: 'incr', path: [ 'details.age' ], value: [ 1 ] } ]);

    expect(res.status).toBe(200);
    expect(dbState.updateCalls).toHaveLength(1);

    const patches = dbState.updateCalls[0]!.patches.map((p: any) => p.get());

    expect(patches[0]).toMatchObject({ op: 'replace', path: [ 'details.age' ], value: [ 31 ], metadata: { id: 'u1', appId: 'app1' } });
    expect(patches[1]).toMatchObject({ op: 'incr', path: [ 'details.age' ], value: [ 1 ] });
    // Always stamped, so a client can't update without moving updatedAt.
    expect(patches[2].path).toEqual([ 'updatedAt' ]);
  });

  it('answers with the account as the write left it', async () => {
    await serve(makeAuthApp(DETAILS_APP));
    // What the database returns for the fields asked for; the fake doesn't apply the patches.
    dbState.getItemsResult = [ storedUser({ password: 'hash', details: { age: 31, $auth_google: { id: 'g1' } } }) ];

    const res = await patch([ ageTo(31) ]);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: 'u1', username: 'ann', userType: 'default', authProviders: [ 'local' ], details: { age: 31 }, appId: 'app1',
    });
    expect([ ...dbState.updateCalls[0]!.options.returnFields ].sort())
      .toEqual([ 'appId', 'authProviders', 'details', 'userType', 'username' ]);
  });

  it('404s when the account behind the token no longer exists', async () => {
    await serve(makeAuthApp(DETAILS_APP));
    dbState.missingIds = [ 'u1' ];

    const res = await patch([ ageTo(31) ]);

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'NotFoundException', message: 'User "u1" no longer exists' });
  });

  it('refuses a missing, empty or non-array patches list', async () => {
    await serve(makeAuthApp());

    for (const body of [ {}, { patches: [] }, { patches: ageTo(31) } ]) {
      const res = await send('PUT', '/user', body, as());

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'InvalidParametersException', message: '"patches" must be a non-empty array' });
    }

    expect(dbState.updateCalls).toHaveLength(0);
  });

  it('takes at most maxBatchSize patches, 20 by default', async () => {
    await serve(makeAuthApp(DETAILS_APP));

    expect((await patch(Array.from({ length: 20 }, () => ageTo(31)))).status).toBe(200);

    const res = await patch(Array.from({ length: 21 }, () => ageTo(31)));

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('A request takes at most 20 patches, not 21');
    expect(dbState.updateCalls).toHaveLength(1);
  });

  it('rejects a patch with no path or value arrays, naming it', async () => {
    await serve(makeAuthApp(DETAILS_APP));

    for (const malformed of [ {}, { path: 'details.age' }, { path: [], value: 'x' }, { path: [ 5 ], value: [ 1 ] } ]) {
      const res = await patch([ ageTo(31), malformed ]);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'InvalidParametersException', message: 'patches[1]: Invalid or missing patch data' });
    }

    expect((await patch([ ageTo(31), 'details.age' ])).body.message).toBe('patches[1] must be an object');
    expect(dbState.updateCalls).toHaveLength(0);
  });

  /**
   * A user patches `password` and fields inside `details`, nothing else.
   * `details` whole is refused too: replacing it would rewrite or drop the
   * auth-owned `$auth_*` subtrees.
   */
  it.each([ 'username', 'userType', 'authProviders', 'devices', 'createdAt', 'updatedAt', 'appId', 'id', 'type', 'version', 'details' ])(
    'refuses to patch %s', async (path) => {
      await serve(makeAuthApp());

      const res = await patch([ { op: 'replace', path: [ path ], value: [ 'x' ] } ]);

      expect(res.status).toBe(400);
      expect(res.body.message).toBe(`patches[0]: Invalid patch paths: "${path}" cannot be updated`);
    });

  /**
   * `$auth_*` subtrees are written by auth strategies at login. A client able
   * to edit `details.$auth_google.id` could repoint its account at another
   * person's provider identity.
   */
  it('refuses to patch an auth-owned detail namespace', async () => {
    await serve(makeAuthApp());

    for (const path of [ 'details.$auth_google', 'details.$auth_google.id', 'details.$anything' ]) {
      const res = await patch([ { op: 'replace', path: [ path ], value: [ { id: 'victim' } ] } ]);

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/cannot be updated/);
    }
  });

  it('names every forbidden path it found in a patch, not just the first', async () => {
    await serve(makeAuthApp());

    const res = await patch([ { op: 'replace', path: [ 'userType', 'devices' ], value: [ 'admin', [] ] } ]);

    expect(res.body.message).toMatch(/userType, devices/);
  });

  it('hashes a password before it reaches the patch', async () => {
    await serve(makeAuthApp());

    await patch([ { op: 'replace', path: [ 'password' ], value: [ 'hunter2' ] } ]);

    const value = dbState.updateCalls[0]!.patches[0].get().value[0];

    expect(value).not.toBe('hunter2');
    expect(value).toMatch(/^\$2[aby]\$/);
  });

  it('hashes each password in a patch', async () => {
    await serve(makeAuthApp());

    await patch([ { op: 'replace', path: [ 'password', 'password' ], value: [ 'hunter2', 'hunter3' ] } ]);

    const values = dbState.updateCalls[0]!.patches[0].get().value;

    expect(values).toHaveLength(2);

    for (const value of values) {
      expect(value).toMatch(/^\$2[aby]\$/);
    }
  });

  it('takes a password only as a non-empty string, replaced', async () => {
    await serve(makeAuthApp());

    // It's hashed whole: an appended hash would leave a password nothing signs in with.
    for (const body of [
      { op: 'append', path: [ 'password' ], value: [ 'more' ] },
      { op: 'remove', path: [ 'password' ], value: [ { i: 0 } ] },
      { op: 'replace', path: [ 'password' ], value: [ 42 ] },
      { op: 'replace', path: [ 'password' ], value: [ '' ] },
    ]) {
      const res = await patch([ body ]);

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('patches[0]: "password" can only be replaced, with a non-empty string');
    }

    expect(dbState.updateCalls).toHaveLength(0);
  });

  it('removes from an array in the details', async () => {
    await serve(makeAuthApp(DETAILS_APP));

    const res = await patch([ { op: 'remove', path: [ 'details.tags' ], value: [ { v: 'old' } ] } ]);

    expect(res.status).toBe(200);
    expect(dbState.updateCalls[0]!.patches[0].get()).toMatchObject({ op: 'remove', path: [ 'details.tags' ], value: [ { v: 'old' } ] });
  });

  it('adds the local provider once when an OAuth-only account sets a password', async () => {
    await serve(makeAuthApp());

    // Setting a password is what makes local login possible, so the account has
    // to start claiming it.
    const oauthOnly = { ...USER as object, authProviders: [ 'google' ] };

    await patch([
      { op: 'replace', path: [ 'password' ], value: [ 'hunter2' ] },
      { op: 'replace', path: [ 'password' ], value: [ 'hunter3' ] },
    ], as(oauthOnly));

    const paths = dbState.updateCalls[0]!.patches.map((p: any) => p.get().path[0]);

    expect(paths.filter((path: string) => path === 'authProviders')).toHaveLength(1);
  });

  it('does not re-add the local provider when the account already has it', async () => {
    await serve(makeAuthApp());

    await patch([ { op: 'replace', path: [ 'password' ], value: [ 'hunter2' ] } ]);

    const paths = dbState.updateCalls[0]!.patches.map((p: any) => p.get().path[0]);

    expect(paths).not.toContain('authProviders');
  });

  it('500s when the token names a user type the application no longer declares', async () => {
    await serve(makeAuthApp());

    // Tokens outlive config edits: a 7-day token minted for a user type that
    // has since been removed is a server-side inconsistency, not bad input.
    const res = await patch([ ageTo(31) ], as({ ...USER as object, userType: 'removed-since' }));

    expect(res.status).toBe(500);
    expect(dbState.updateCalls).toHaveLength(0);
  });

  it('rejects a patch the user schema does not allow, naming it', async () => {
    await serve(makeAuthApp(DETAILS_APP));

    const res = await patch([ ageTo(31), { op: 'replace', path: [ 'details.ghost' ], value: [ 'x' ] } ]);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/^patches\[1\]: Invalid JSON Patch: /);
    expect(dbState.updateCalls).toHaveLength(0);
  });

  it('400s a patch it cannot even construct', async () => {
    await serve(makeAuthApp());

    for (const body of [
      { op: 'move', path: [ 'details.age' ], value: [ 1 ] },
      { op: 'replace', path: [ 'details.age', 'details.city' ], value: [ 1 ] },
    ]) {
      const res = await patch([ body ]);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: 'InvalidParametersException', message: expect.stringMatching(/^patches\[0\]: Invalid JSON Patch: /) });
    }

    expect(dbState.updateCalls).toHaveLength(0);
  });

  it('401s without a token and 400s without a principal', async () => {
    await serve(makeAuthApp());

    expect((await patch([ { op: 'replace', path: [ 'x' ], value: [ 1 ] } ], APP_ONLY)).status).toBe(401);

    await server.close();
    await serve(makeApp(), false);

    expect((await patch([ { op: 'replace', path: [ 'x' ], value: [ 1 ] } ], APP_ONLY)).status).toBe(400);
  });
});

