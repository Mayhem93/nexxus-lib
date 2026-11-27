/**
 * The websockets transport is tested against a REAL `ws` server and REAL `ws`
 * clients on an ephemeral port — the frames asserted here are the bytes a
 * device would actually receive. Only the services behind it (redis, database,
 * message queue) are fakes, as everywhere else in this package.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { NexxusWebsocketsTransportWorker, NexxusBaseWorker, NexxusWorkerUnsupportedEventException } from '@mayhem93/nexxus-worker-lib';
import { NexxusDevice, NexxusRedisSubscription, RedisDeviceInvalidParamsException } from '@mayhem93/nexxus-redis';
import { NexxusApplication, NexxusToken } from '@mayhem93/nexxus-core-lib';
import { makeHarness, logger, mqState, getFreePort, resetWorkerStatics, type WorkerHarness } from './harness';

import WebSocket from 'ws';

import * as https from 'node:https';
import * as path from 'node:path';
import { readFileSync } from 'node:fs';

const workers: any[] = [];
const sockets: WebSocket[] = [];
let h: WorkerHarness;
let wsPort: number;

afterEach(async () => {
  for (const s of sockets) {
    s.removeAllListeners();

    if (s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING) s.terminate();
  }

  sockets.length = 0;

  for (const w of workers) await w.close().catch(() => {});
  workers.length = 0;

  vi.restoreAllMocks();
});

const SIGNING_SECRET = 'ws-test-secret';

/** The application whose key device tokens are signed with. */
let app: NexxusApplication;

/** A worker with its WS server already listening on a free port, and an app loaded. */
const build = async (appConfig: Record<string, unknown> = {}): Promise<any> => {
  wsPort = await getFreePort();

  resetWorkerStatics(NexxusBaseWorker);
  h = await makeHarness({ port: wsPort, ...appConfig });

  // The worker verifies device tokens against the app registry it loads at
  // boot, so registration needs a loaded app — not just a device in Redis.
  app = new NexxusApplication({
    id: 'app1', type: 'application', signingSecret: SIGNING_SECRET, name: 'A',
    schema: { runs: { fields: { note: { type: 'string' } } } },
  } as never);
  (NexxusBaseWorker as any).loadedApps.set('app1', app);

  const w = new NexxusWebsocketsTransportWorker(h.services) as any;

  workers.push(w);

  // The parts of `init()` these tests need, in its order: the queue is
  // connected before the slot is picked.
  await h.mq.connect();
  await w.beforeConsume(); // picks slot 0 → queueName 'websockets-transport_0'
  await w.initTransport();

  return w;
};

/** A device token exactly as the API would mint it. */
const tokenFor = (deviceId: string, over: Record<string, unknown> = {}): string =>
  NexxusToken.issue(app, { appId: 'app1', deviceId, ...over });

/**
 * Seed a device document in the in-memory redis so NexxusDevice ops resolve.
 * It has a live session unless told otherwise — registration refuses a device
 * whose session has ended. Pass `session: undefined` to seed one that has.
 */
const seedDevice = (id: string, over: Record<string, unknown> = {}) => {
  h.redisClient.store.set(NexxusDevice.getKey(id), {
    type: 'json',
    value: {
      id, appId: 'app1', name: 'D', connections: {},
      session: { hash: 'not-read-by-the-transport', expiresAt: Math.floor(Date.now() / 1000) + 86400 },
      ...over,
    },
  } as never);
};

const storedDevice = (id: string): any =>
  (h.redisClient.store.get(NexxusDevice.getKey(id)) as { value: any } | undefined)?.value;

/** The ids of the connections device `id` has open in Redis. */
const openConnections = (id: string): string[] => Object.keys(storedDevice(id)?.connections ?? {});

/** What a successful `register` answers: the new connection's id. */
const REGISTERED = { event: 'register', data: { success: true, connectionId: expect.any(String) } };

const connect = (options?: WebSocket.ClientOptions): Promise<WebSocket> => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`, options);

  sockets.push(ws);
  ws.once('open', () => resolve(ws));
  ws.once('error', reject);
});

/** Resolves with the next frame the server sends. Attach BEFORE sending. */
const nextFrame = (ws: WebSocket): Promise<any> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out waiting for a frame')), 2000);

  ws.once('message', raw => {
    clearTimeout(timer);

    try {
      resolve(JSON.parse(raw.toString()));
    } catch (e) {
      reject(e);
    }
  });
});

const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
  const deadline = Date.now() + 2000;

  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);

    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

const register = (token: unknown, previousConnectionId?: unknown) =>
  JSON.stringify({ event: 'register', data: { token, previousConnectionId } });

/** The connection id each socket's `register` reply named. */
const connectionIds = new WeakMap<WebSocket, string>();

/** The connection id `client` registered with. */
const connectionIdOf = (client: WebSocket): string => connectionIds.get(client)!;

/**
 * Register a connection of a device end-to-end and hand back its live socket.
 * The device is seeded unless it exists, so a second call adds a second
 * connection to it.
 */
const registered = async (w: any, deviceId = 'd1', token = tokenFor(deviceId)): Promise<WebSocket> => {
  if (!storedDevice(deviceId)) {
    seedDevice(deviceId);
  }

  const client = await connect();
  const reply = nextFrame(client);

  client.send(register(token));

  const frame = await reply;

  expect(frame).toEqual(REGISTERED);
  connectionIds.set(client, frame.data.connectionId);

  return client;
};

const CREATED = {
  event: 'model_created',
  model: { id: 'r1', appId: 'app1', type: 'runs', title: 'hello' },
  metadata: { channels: [ 'nexxus:subscription:app1:runs' ] },
} as any;

describe('NexxusWebsocketsTransportWorker.initTransport', () => {
  it('listens on the configured port and accepts a connection', async () => {
    const w = await build();

    await connect();

    expect(logger.has('info', new RegExp(`WebSocket server listening on port ${wsPort}`))).toBe(true);
    await waitFor(() => w.wsToNexxusClientMap.size === 1, 'the connection to be tracked');
    expect(logger.has('info', /New client connected with ID: "[0-9a-f-]{36}"/)).toBe(true);
  });

  it('rejects when the port is already taken', async () => {
    await build();

    resetWorkerStatics(NexxusBaseWorker);
    h = await makeHarness({ port: wsPort }); // same port, still held by the first server

    const second = new NexxusWebsocketsTransportWorker(h.services) as any;

    workers.push(second);

    await expect(second.initTransport()).rejects.toThrow(/EADDRINUSE|address already in use/i);
  });

  it('logs a server-level error raised after the bind instead of crashing', async () => {
    const w = await build();

    // Without a lasting listener this would be an unhandled 'error' event, which
    // is fatal to the process.
    w.server.emit('error', new Error('server exploded'));

    expect(logger.has('error', /WebSocket server error: server exploded/)).toBe(true);
  });
});

describe('NexxusWebsocketsTransportWorker over TLS', () => {
  /** A self-signed certificate for localhost, 127.0.0.1 and ::1, made for these tests. */
  const TLS_DIR = path.join(process.cwd(), 'tests/fixtures/tls');
  const SSL = {
    sslKeyPath: path.join(TLS_DIR, 'localhost-key.pem'),
    sslCertPath: path.join(TLS_DIR, 'localhost-cert.pem'),
  };
  const CERT = readFileSync(SSL.sslCertPath);

  /** A `wss://` client that trusts only the test certificate. */
  const connectSecurely = (): Promise<WebSocket> => new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${wsPort}`, { ca: CERT });

    sockets.push(ws);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });

  it('serves wss:// with the configured certificate, and registers over it', async () => {
    await build({ ssl: SSL });

    expect(logger.has('info', new RegExp(`WebSocket server listening on port ${wsPort} \\(TLS\\)`))).toBe(true);

    seedDevice('d1');

    const client = await connectSecurely();
    const reply = nextFrame(client);

    client.send(register(tokenFor('d1')));

    expect(await reply).toEqual(REGISTERED);
  });

  it('accepts TLS connections only', async () => {
    await build({ ssl: SSL });

    await expect(connect()).rejects.toThrow();
  });

  it('answers a plain HTTPS request with 426', async () => {
    await build({ ssl: SSL });

    const status = await new Promise<number>((resolve, reject) => {
      https.get({ host: '127.0.0.1', port: wsPort, path: '/', ca: CERT, agent: false }, res => {
        res.resume();
        resolve(res.statusCode!);
      }).on('error', reject);
    });

    expect(status).toBe(426);
  });

  it('stops listening when the transport closes', async () => {
    const w = await build({ ssl: SSL });

    await w.close();

    await expect(connectSecurely()).rejects.toThrow();
  });

  it('fails to start when a certificate file is missing', async () => {
    await expect(build({ ssl: { ...SSL, sslKeyPath: '/no/such/key.pem' } })).rejects.toThrow(/ENOENT/);
  });
});

describe('NexxusWebsocketsTransportWorker registration', () => {
  it('registers a connection and opens it on this worker\'s slot queue', async () => {
    const w = await build();
    const client = await registered(w);

    expect(storedDevice('d1').connections[connectionIdOf(client)]).toMatchObject({
      transport: 'websockets-transport_0', type: 'volatile', subscriptions: [],
    });
    expect(w.registeredClients.get(connectionIdOf(client))).toBeDefined();
    expect(w.unregisteredClients.size).toBe(0);
    expect(logger.has('info', /Client "[0-9a-f-]{36}" registered with device ID: "d1"/)).toBe(true);
  });

  /** Two tabs of one browser are one device with one session. */
  it('registers each connection of a device on its own', async () => {
    const w = await build();
    const tab1 = await registered(w);
    const tab2 = await registered(w);

    expect(connectionIdOf(tab1)).not.toBe(connectionIdOf(tab2));
    expect(openConnections('d1').sort()).toEqual([ connectionIdOf(tab1), connectionIdOf(tab2) ].sort());
    expect(w.registeredClients.size).toBe(2);
  });

  it('rejects a valid token whose device no longer exists', async () => {
    await build();

    const client = await connect();
    const reply = nextFrame(client);

    // Correctly signed, but the record was reaped — the token proves identity,
    // not existence.
    client.send(register(tokenFor('ghost')));

    expect(await reply).toEqual({
      event: 'error',
      data: { message: 'The device this token was issued to no longer exists.', code: 'DEVICE_NOT_FOUND' },
    });
  });

  it('rejects a missing or blank token', async () => {
    await build();

    for (const bad of [ undefined, '', '   ', 42 ]) {
      const client = await connect();
      const reply = nextFrame(client);

      client.send(register(bad));

      // `undefined` drops the key entirely, so it trips the "missing data" guard
      // on the way in rather than the token check.
      expect(await reply).toMatchObject({ event: 'error', data: { code: 'INVALID_PARAMETERS' } });
    }
  });

  /**
   * The point of the whole exercise: a client can no longer name a device, only
   * present a token that names one. A token signed with anything but this
   * application's key buys nothing.
   */
  it('rejects a token signed with the wrong key', async () => {
    await build();
    seedDevice('d1');

    const impostor = new NexxusApplication({
      id: 'app1', type: 'application', signingSecret: 'not-the-real-secret', name: 'A',
      schema: { runs: { fields: { note: { type: 'string' } } } },
    } as never);

    const client = await connect();
    const reply = nextFrame(client);

    client.send(register(NexxusToken.issue(impostor, { appId: 'app1', deviceId: 'd1' })));

    expect(await reply).toMatchObject({
      event: 'error',
      data: { message: expect.stringMatching(/^Invalid token:/), code: 'INVALID_PARAMETERS' },
    });
  });

  it('rejects a token for an application this worker has not loaded', async () => {
    await build();
    seedDevice('d1');

    const other = new NexxusApplication({
      id: 'other-app', type: 'application', signingSecret: SIGNING_SECRET, name: 'B',
      schema: { runs: { fields: { note: { type: 'string' } } } },
    } as never);

    const client = await connect();
    const reply = nextFrame(client);

    client.send(register(NexxusToken.issue(other, { appId: 'other-app', deviceId: 'd1' })));

    expect(await reply).toMatchObject({
      event: 'error',
      data: { message: /unknown application "other-app"/.source ? expect.stringContaining('unknown application') : '' },
    });
  });

  it('tells a client with an expired token to refresh it and register again', async () => {
    await build();
    seedDevice('d1');

    // Same signing key, so the signature is fine — only `exp` has passed. The
    // client needs to go get a new token, which is a different instruction from
    // "your token is invalid".
    //
    // Minted two hours ago, so its one-hour lifetime has already run out. Only
    // `Date` is faked, and only around the mint — the socket runs on real time.
    vi.useFakeTimers({ toFake: [ 'Date' ] });
    vi.setSystemTime(Date.now() - 2 * 60 * 60 * 1000);

    let expired: string;

    try {
      expired = NexxusToken.issue(app, { appId: 'app1', deviceId: 'd1' });
    } finally {
      vi.useRealTimers();
    }

    const client = await connect();
    const reply = nextFrame(client);

    client.send(register(expired));

    expect(await reply).toEqual({
      event: 'error',
      data: {
        message: 'Token has expired — refresh it and register again.',
        code: 'TOKEN_EXPIRED',
      },
    });
  });

  it('rejects a token that carries no device', async () => {
    await build();

    const client = await connect();
    const reply = nextFrame(client);

    client.send(register(NexxusToken.issue(app, { appId: 'app1' })));

    expect(await reply).toMatchObject({
      event: 'error',
      data: { message: expect.stringContaining('carries no device'), code: 'INVALID_PARAMETERS' },
    });
  });

  it('rejects a frame that is not a token at all', async () => {
    await build();

    const client = await connect();
    const reply = nextFrame(client);

    client.send(register('not-a-jwt'));

    expect(await reply).toMatchObject({ event: 'error', data: { code: 'INVALID_PARAMETERS' } });
  });

  it('warns when an already registered client tries to register again', async () => {
    const w = await build();
    const client = await registered(w);

    client.send(register(tokenFor('d1')));

    await waitFor(
      () => logger.has('warning', /is already registered with device ID: "d1"/),
      'the already-registered warning'
    );
    expect(w.registeredClients.size).toBe(1);
  });

  /**
   * The client used to mark ITSELF registered before the worker's redis write,
   * and the worker listened with `once`. A transient redis failure therefore
   * bricked the connection for good: the client looked registered to itself, so
   * every retry was refused as "already registered", while the worker had no
   * route to it.
   */
  it('stays retryable when the registration write fails', async () => {
    const w = await build();

    seedDevice('d1');

    const client = await connect();

    vi.spyOn(h.redisClient, 'evalSha').mockRejectedValueOnce(new Error('connection lost'));

    const failure = nextFrame(client);

    client.send(register(tokenFor('d1')));

    expect(await failure).toMatchObject({ event: 'error', data: { code: 'INTERNAL_SERVER_ERROR' } });
    expect(w.registeredClients.size).toBe(0);
    expect(logger.has('error', /Unexpected error during client registration for device ID "d1"/)).toBe(true);

    // The retry must get through.
    const success = nextFrame(client);

    client.send(register(tokenFor('d1')));

    expect(await success).toEqual(REGISTERED);
    expect(w.registeredClients.size).toBe(1);
    expect(openConnections('d1')).toHaveLength(1);
  });

  it('reports an invalid-parameters error when the device update is rejected', async () => {
    const w = await build();

    seedDevice('d1');

    const client = await connect();

    vi.spyOn(NexxusDevice, 'openConnection').mockRejectedValueOnce(new RedisDeviceInvalidParamsException('bad field'));

    const reply = nextFrame(client);

    client.send(register(tokenFor('d1')));

    expect(await reply).toMatchObject({
      event: 'error',
      data: { message: 'Invalid parameters for device with ID "d1": bad field', code: 'INVALID_PARAMETERS' },
    });
    expect(w.registeredClients.size).toBe(0);
  });

  /** The guard that keeps `on` (rather than `once`) from opening up register spam. */
  it('refuses a second register frame while the first is still in flight', async () => {
    const w = await build();

    seedDevice('d1');

    const client = await connect();
    const frames: any[] = [];

    client.on('message', raw => frames.push(JSON.parse(raw.toString())));

    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const realGet = h.redisClient.json.get.bind(h.redisClient.json);

    vi.spyOn(h.redisClient.json, 'get').mockImplementationOnce(async (...args: any[]) => {
      await gate;

      return realGet(...(args as [string]));
    });

    client.send(register(tokenFor('d1')));
    client.send(register(tokenFor('d1')));

    await waitFor(() => logger.has('warning', /already has a registration in flight/), 'the in-flight warning');

    release();

    await waitFor(() => frames.length > 0, 'the registration reply');

    expect(frames).toEqual([ REGISTERED ]); // exactly one reply
    expect(w.registeredClients.size).toBe(1);
  });

  it('answers with an internal error when the device lookup fails outright', async () => {
    const w = await build();

    const client = await connect();

    // Not a missing key — redis itself failing. The token verifies, so this
    // surfaces through the worker's registration handler rather than as a
    // rejected credential.
    vi.spyOn(h.redisClient.json, 'get').mockRejectedValueOnce(new Error('redis down'));

    const reply = nextFrame(client);

    client.send(register(tokenFor('d1')));

    expect(await reply).toEqual({
      event: 'error',
      data: {
        message: 'An unexpected error occurred while registering the device.',
        code: 'INTERNAL_SERVER_ERROR',
      },
    });
    expect(logger.has('error', /Unexpected error during client registration/)).toBe(true);
    expect(w.registeredClients.size).toBe(0);
  });
});

describe('NexxusWebsocketsTransportWorker inbound frame handling', () => {
  /**
   * The frame parse used to be unguarded inside an async listener, so one
   * malformed frame from any client became an unhandled rejection and took the
   * whole worker down — every other device's live connection with it.
   */
  it('answers a non-JSON frame with an error and keeps serving', async () => {
    const w = await build();

    const client = await connect();
    const reply = nextFrame(client);

    client.send('}{ not json');

    expect(await reply).toMatchObject({ event: 'error', data: { code: 'INVALID_PARAMETERS' } });
    expect((await reply).data.message).toMatch(/Message is not valid JSON/);

    // Still alive and able to complete a real handshake.
    seedDevice('d1');

    const success = nextFrame(client);

    client.send(register(tokenFor('d1')));

    expect(await success).toEqual(REGISTERED);
    expect(w.registeredClients.size).toBe(1);
  });

  it('rejects a JSON frame that is not an object', async () => {
    await build();

    const client = await connect();
    const reply = nextFrame(client);

    client.send('"just a string"');

    expect(await reply).toMatchObject({
      event: 'error',
      data: { message: 'Message must be a JSON object.', code: 'INVALID_PARAMETERS' },
    });
  });

  it('rejects a frame with no event type', async () => {
    await build();

    const client = await connect();
    const reply = nextFrame(client);

    client.send(JSON.stringify({ data: { deviceId: 'd1' } }));

    expect(await reply).toMatchObject({
      event: 'error',
      data: { message: 'Missing event type in message.', code: 'INVALID_PARAMETERS' },
    });
  });

  it('rejects a frame with no data', async () => {
    await build();

    const client = await connect();
    const reply = nextFrame(client);

    client.send(JSON.stringify({ event: 'register' }));

    expect(await reply).toMatchObject({
      event: 'error',
      data: { message: 'Missing data in message.', code: 'INVALID_PARAMETERS' },
    });
  });

  it('warns about an unknown client event without answering', async () => {
    await build();

    const client = await connect();

    client.send(JSON.stringify({ event: 'teleport', data: { x: 1 } }));

    await waitFor(() => logger.has('warning', /Unknown client event: teleport/), 'the unknown-event warning');
  });

  /**
   * The backstop behind `processMessage`'s own try/catch: if even sending the
   * error reply fails (socket died mid-reply), that must be a log line and not
   * an unhandled rejection.
   */
  it('logs rather than crashing when the error reply itself fails', async () => {
    const w = await build();
    const client = await connect();

    await waitFor(() => w.wsToNexxusClientMap.size === 1, 'the connection to be tracked');

    const nxxClient = [ ...w.wsToNexxusClientMap.values() ][0];

    vi.spyOn(nxxClient, 'sendError').mockImplementation(() => { throw new Error('socket gone'); });

    // A blank token makes processMessage throw; sendError then fails too, which
    // is the only way to reach the backstop.
    client.send(register(''));

    await waitFor(
      () => logger.has('error', /Unhandled error processing message from client "[0-9a-f-]{36}"/),
      'the backstop log'
    );
  });

  it('survives a socket-level error', async () => {
    const w = await build();

    await connect();
    await waitFor(() => w.wsToNexxusClientMap.size === 1, 'the connection to be tracked');

    const serverWs = [ ...w.wsToNexxusClientMap.keys() ][0];

    // A ws socket with no 'error' listener throws; any client can provoke one
    // with a malformed frame or an abrupt reset.
    serverWs.emit('error', new Error('socket exploded'));

    expect(logger.has('error', /WebSocket error for client "[0-9a-f-]{36}": socket exploded/)).toBe(true);
  });
});

describe('NexxusWebsocketsTransportWorker.sendToConnection', () => {
  it('delivers a model event to the registered connection over the wire', async () => {
    const w = await build();
    const client = await registered(w);

    const frame = nextFrame(client);

    await w.sendToConnection('d1', connectionIdOf(client), CREATED);

    expect(await frame).toEqual({ event: 'model_created', data: CREATED });
  });

  it('delivers to that connection only, not to the device\'s others', async () => {
    const w = await build();
    const tab1 = await registered(w);
    const tab2 = await registered(w);
    let reachedTab2 = false;

    tab2.on('message', () => { reachedTab2 = true; });

    const frame = nextFrame(tab1);

    await w.sendToConnection('d1', connectionIdOf(tab1), CREATED);

    expect(await frame).toEqual({ event: 'model_created', data: CREATED });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(reachedTab2).toBe(false);
  });

  it('delivers update and delete events the same way', async () => {
    const w = await build();
    const client = await registered(w);

    for (const data of [
      { event: 'model_updated', model: { id: 'r1', version: 2 }, patches: [], metadata: { channels: [] } },
      { event: 'model_deleted', model: { id: 'r1', appId: 'app1', type: 'runs' }, metadata: { channels: [] } },
    ] as any[]) {
      const frame = nextFrame(client);

      await w.sendToConnection('d1', connectionIdOf(client), data);

      expect(await frame).toEqual({ event: data.event, data });
    }
  });

  it('tells the connection how a request it sent ended', async () => {
    const w = await build();
    const client = await registered(w);

    for (const data of [
      { event: 'request_completed', requestId: 'req-1' },
      { event: 'request_completed', requestId: 'req-3', items: [ 0, 2 ] },
      { event: 'request_failed', requestId: 'req-2', reason: 'not_found', message: 'Model instance with ID "r1" not found' },
      { event: 'request_failed', requestId: 'req-3', items: [ { index: 1, reason: 'not_found', message: 'Model instance with ID "r2" not found' } ] },
    ] as any[]) {
      const frame = nextFrame(client);

      await w.sendToConnection('d1', connectionIdOf(client), data);

      expect(await frame).toEqual({ event: data.event, data });
    }
  });

  it('sends the connection that sent a request the events naming it, then request_completed', async () => {
    const w = await build();
    const client = await registered(w);
    const frames: any[] = [];
    const second = { ...CREATED, model: { ...CREATED.model, id: 'r2' } };

    client.on('message', raw => frames.push(JSON.parse(raw.toString())));

    await w.processMessage({ payload: {
      event: 'device_message',
      recipients: [ { deviceId: 'd1', connectionId: connectionIdOf(client) } ],
      events: [ CREATED, second ],
      origin: `req-1|d1|${connectionIdOf(client)}`,
    } });

    await waitFor(() => frames.length === 3, 'three frames');

    expect(frames).toEqual([
      { event: 'model_created', data: { ...CREATED, metadata: { ...CREATED.metadata, requestId: 'req-1' } } },
      { event: 'model_created', data: { ...second, metadata: { ...second.metadata, requestId: 'req-1' } } },
      { event: 'request_completed', data: { event: 'request_completed', requestId: 'req-1' } },
    ]);
  });

  it('logs and ignores a connection it does not hold', async () => {
    const w = await build();

    await expect(w.sendToConnection('ghost', 'c-ghost', CREATED)).resolves.toBeUndefined();
    expect(logger.has('info', /No registered connection "c-ghost" for device ID: "ghost"/)).toBe(true);
  });

  it('fails a device event it does not deliver with a terminal error, so the message is dead-lettered', async () => {
    const w = await build();
    const client = await registered(w);

    const err = await w.sendToConnection('d1', connectionIdOf(client), { event: 'model_imploded', metadata: { channels: [] } } as any)
      .catch((e: unknown) => e) as NexxusWorkerUnsupportedEventException;

    expect(err).toBeInstanceOf(NexxusWorkerUnsupportedEventException);
    expect(err.terminal).toBe(true);
    expect(err.message).toBe('The websockets transport doesn\'t deliver "model_imploded" events');
  });

  it('drops the message instead of erroring when the socket is already closing', async () => {
    const w = await build();
    const client = await registered(w);

    const serverWs = [ ...w.wsToNexxusClientMap.keys() ][0];

    serverWs.close(); // readyState → CLOSING, synchronously

    await expect(w.sendToConnection('d1', connectionIdOf(client), CREATED)).resolves.toBeUndefined();
    expect(logger.entries.some(e => /Dropped a message for client .* socket is not open/.test(e.message))).toBe(true);
  });
});

describe('NexxusWebsocketsTransportWorker disconnect', () => {
  it('tears the connection down and forgets it', async () => {
    const w = await build();
    const client = await registered(w);

    client.close();

    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the disconnect to be handled');

    expect(w.registeredClients.size).toBe(0);
    expect(openConnections('d1')).toEqual([]);
    expect(logger.has('info', /disconnected with device ID: "d1/)).toBe(true);
  });

  it('forgets a client that disconnects before registering', async () => {
    const w = await build();
    const client = await connect();

    await waitFor(() => w.unregisteredClients.size === 1, 'the connection to be tracked');

    client.close();

    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the disconnect to be handled');

    expect(w.unregisteredClients.size).toBe(0);
  });

  /**
   * The local map cleanup used to sit after the awaited redis update inside the
   * same try, so a failed update leaked a client reference per disconnect and
   * drifted `totalConnections` upward permanently.
   */
  it('still cleans up its maps when the redis unregister fails', async () => {
    const w = await build();
    const client = await registered(w);

    vi.spyOn(h.redisClient, 'evalSha').mockRejectedValue(new Error('connection lost'));

    client.close();

    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the disconnect to be handled');

    expect(w.registeredClients.size).toBe(0);
    expect(logger.has('error', /Unexpected error on client disconnect/)).toBe(true);
    expect(await w.getOwnStats()).toEqual({
      registeredClients: 0,
      unregisteredClients: 0,
      totalConnections: 0,
    });
  });

  it('reports a rejected device update on disconnect distinctly', async () => {
    const w = await build();
    const client = await registered(w);

    vi.spyOn(NexxusDevice, 'closeConnection').mockRejectedValueOnce(new RedisDeviceInvalidParamsException('bad field'));

    client.close();

    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the disconnect to be handled');

    expect(logger.has('error', /Error updating device on disconnect for device ID "d1"/)).toBe(true);
    expect(w.registeredClients.size).toBe(0);
  });

  it('ignores a close event for a connection it has already forgotten', async () => {
    const w = await build();
    const client = await registered(w);
    const serverWs = [ ...w.wsToNexxusClientMap.keys() ][0];
    const disconnectLogs = () => logger.entries.filter(e => /disconnected with device ID/.test(e.message)).length;

    client.close();

    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the disconnect to be handled');
    expect(disconnectLogs()).toBe(1);

    // A repeat 'close' for the same socket must be a no-op, not a second
    // unregister against redis.
    serverWs.emit('close', 1000, Buffer.from(''));

    await new Promise(resolve => setImmediate(resolve));

    expect(disconnectLogs()).toBe(1);
  });

  /**
   * A tab that reloads opens its new connection while the old one's close is
   * still on its way. The old one closing must leave the new one, and its
   * routes, alone.
   */
  it('leaves the device\'s other connection on this node alone when one closes', async () => {
    const w = await build();
    const sub = () => new NexxusRedisSubscription({ appId: 'app1', model: 'runs' });
    const older = await registered(w);
    const newer = await registered(w);

    await NexxusDevice.addSubscription('d1', connectionIdOf(newer), sub());

    older.close();

    await waitFor(() => w.wsToNexxusClientMap.size === 1, 'the older connection to be forgotten');

    expect(w.registeredClients.size).toBe(1);
    expect(openConnections('d1')).toEqual([ connectionIdOf(newer) ]);
    expect(await sub().getAllDevices()).toEqual(new Set([ `d1|websockets-transport_0|${connectionIdOf(newer)}` ]));

    const delivered = nextFrame(newer);

    await w.sendToConnection('d1', connectionIdOf(newer), CREATED);

    expect((await delivered).event).toBe('model_created');
  });

  it('leaves the device\'s connections on other nodes alone', async () => {
    const w = await build();

    seedDevice('d1', {
      connections: { elsewhere: { transport: 'websockets-transport_9', type: 'volatile', subscriptions: [], connectedAt: 'x' } },
    });

    const client = await registered(w);

    client.close();

    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the disconnect to be handled');

    expect(w.registeredClients.size).toBe(0);
    expect(openConnections('d1')).toEqual([ 'elsewhere' ]);
  });

  /**
   * Without waiting, the teardown finds no device registered on the connection,
   * and the registration finishing after it opens the connection in Redis, with
   * no socket behind it.
   */
  it('tears down a connection whose registration was still in flight when it closed', async () => {
    const w = await build();

    seedDevice('d1');

    const client = await connect();

    await waitFor(() => w.wsToNexxusClientMap.size === 1, 'the connection to be tracked');

    const serverWs = [ ...w.wsToNexxusClientMap.keys() ][0];

    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const realGet = h.redisClient.json.get.bind(h.redisClient.json);
    // Holds the registration at its first Redis read.
    const get = vi.spyOn(h.redisClient.json, 'get').mockImplementationOnce(async (...args: any[]) => {
      await gate;

      return realGet(...(args as [string]));
    });

    client.send(register(tokenFor('d1')));
    await waitFor(() => get.mock.calls.length === 1, 'the registration to reach Redis');

    client.close();
    await waitFor(() => serverWs.readyState === WebSocket.CLOSED, 'the server to see the close');

    release();

    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the disconnect to be handled');

    expect(w.registeredClients.size).toBe(0);
    expect(openConnections('d1')).toEqual([]);
  });
});

describe('NexxusWebsocketsTransportWorker heartbeat', () => {
  /** The server side of the only connection the worker holds. */
  const serverSocket = (w: any): WebSocket => [ ...w.wsToNexxusClientMap.keys() ][0];
  /** The worker's client for that connection; its `heartbeat` is what its timer calls. */
  const serverClient = (w: any): any => [ ...w.wsToNexxusClientMap.values() ][0];

  /**
   * A device that disappears without closing, on a dropped network or a
   * sleeping laptop, never answers a ping. Its connection has to end and be
   * torn down, instead of looking open until a write to it fails.
   */
  it('ends a connection that stops answering pings, and tears it down', async () => {
    const w = await build();

    seedDevice('d1');

    const client = await connect({ autoPong: false });
    const reply = nextFrame(client);

    client.send(register(tokenFor('d1')));
    expect(await reply).toEqual(REGISTERED);

    const closed = closeOf(client);
    const connection = serverClient(w);

    connection.heartbeat();
    // Time for a pong that never comes.
    await new Promise(resolve => setTimeout(resolve, 50));
    connection.heartbeat();

    expect((await closed).code).toBe(1006);
    await waitFor(() => openConnections('d1').length === 0, 'the connection to be torn down');
    expect(w.registeredClients.size).toBe(0);
    expect(logger.has('info', /stopped answering pings/)).toBe(true);
  });

  it('keeps a connection that answers', async () => {
    const w = await build();

    await registered(w);

    const connection = serverClient(w);
    const answered = new Promise(resolve => serverSocket(w).once('pong', resolve));

    connection.heartbeat();
    await answered;
    connection.heartbeat();

    expect(serverSocket(w).readyState).toBe(WebSocket.OPEN);
  });

  it('pings each connection every heartbeatInterval seconds, every 30 when it is not set', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    for (const config of [ { heartbeatInterval: 45 }, {} ]) {
      const w = await build(config);

      await connect();
      await waitFor(() => w.wsToNexxusClientMap.size === 1, 'the connection to be tracked');
    }

    const delays = setIntervalSpy.mock.calls.map(call => call[1]);

    expect(delays).toContain(45_000);
    expect(delays).toContain(30_000);
  });

  it('stops pinging a connection once it closes', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const w = await build();
    const client = await connect();

    await waitFor(() => w.wsToNexxusClientMap.size === 1, 'the connection to be tracked');

    const timer = serverClient(w).heartbeatTimer;

    client.close();
    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the disconnect to be handled');

    expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
  });
});

describe('NexxusWebsocketsTransportWorker register timeout', () => {
  // Fractions of a second: the config isn't schema-checked here, so a test
  // doesn't have to wait the 5 s minimum.
  it('closes a connection that has not registered in time with 4004', async () => {
    const w = await build({ registerTimeout: 0.05 });
    const client = await connect();

    expect(await closeOf(client)).toEqual({ code: 4004, reason: 'register_timeout' });
    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the connection to be dropped');
    expect(logger.has('info', /didn't register within 0\.05 s; closing it/)).toBe(true);
  });

  it('leaves a connection that registered in time open', async () => {
    const w = await build({ registerTimeout: 0.05 });
    const client = await registered(w);

    await new Promise(resolve => setTimeout(resolve, 150));

    expect(client.readyState).toBe(WebSocket.OPEN);
  });

  it('waits registerTimeout seconds, 30 when it is not set', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    for (const config of [ { registerTimeout: 12 }, {} ]) {
      const w = await build(config);

      await connect();
      await waitFor(() => w.wsToNexxusClientMap.size === 1, 'the connection to be tracked');
    }

    const delays = setTimeoutSpy.mock.calls.map(call => call[1]);

    expect(delays).toContain(12_000);
    expect(delays).toContain(30_000);
  });

  it('stops the timer once the connection closes', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const w = await build();
    const client = await connect();

    await waitFor(() => w.wsToNexxusClientMap.size === 1, 'the connection to be tracked');

    const cleared = clearTimeoutSpy.mock.calls.length;

    client.close();
    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the disconnect to be handled');

    expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(cleared);
  });
});

describe('NexxusWebsocketsTransportWorker message size limit', () => {
  /**
   * The client compresses a message this repetitive to a few bytes, so this
   * also shows the limit applies to the message as decompressed.
   */
  it('closes a connection whose message is over maxMessageSize with 1009', async () => {
    await build();

    const client = await connect();
    const closed = closeOf(client);

    client.send(register('x'.repeat(16_384)));

    expect((await closed).code).toBe(1009);
  });

  it('reads a message up to the limit', async () => {
    await build();

    const client = await connect();
    const reply = nextFrame(client);

    // Refused as a token, not as a message.
    client.send(register('x'.repeat(16_000)));

    expect(await reply).toMatchObject({ event: 'error', data: { code: 'INVALID_PARAMETERS' } });
    expect(client.readyState).toBe(WebSocket.OPEN);
  });

  it('takes maxMessageSize bytes, 16384 when it is not set', async () => {
    for (const [ config, expected ] of [ [ { maxMessageSize: 65_536 }, 65_536 ], [ {}, 16_384 ] ] as const) {
      const w = await build(config);

      expect(w.server.options.maxPayload).toBe(expected);
    }
  });
});

describe('NexxusWebsocketsTransportWorker.getOwnStats', () => {
  it('counts registered, unregistered and total connections', async () => {
    const w = await build();

    await registered(w, 'd1');
    await connect(); // connected but never registered

    await waitFor(() => w.wsToNexxusClientMap.size === 2, 'both connections to be tracked');

    expect(await w.getOwnStats()).toEqual({
      registeredClients: 1,
      unregisteredClients: 1,
      totalConnections: 2,
    });
  });
});

describe('NexxusWebsocketsTransportWorker.close', () => {
  it('releases the slot queue and stops accepting connections', async () => {
    const w = await build();

    await w.close();
    workers.length = 0; // already closed; don't double-close in afterEach

    // The awaited super.close() is what deletes the per-slot queue.
    expect(mqState.deletedQueues).toEqual([ 'websockets-transport_0' ]);
    expect(logger.has('info', /WebSocket server closed/)).toBe(true);
    await expect(connect()).rejects.toThrow(/ECONNREFUSED/);
  });

  it('surfaces a failure to close the server', async () => {
    const w = await build();

    await w.close();
    workers.length = 0;

    // Second time round the ws server is already down, so its close callback
    // hands back an error rather than resolving.
    await expect(w.close()).rejects.toThrow(/not running/i);
  });

  /**
   * Nothing tears a device's routes down once Redis has closed: they would keep
   * pointing the Transport Manager at a queue that no longer exists.
   */
  it('ends every connection with 1012, and tears each down before Redis closes', async () => {
    const w = await build();
    const sub = () => new NexxusRedisSubscription({ appId: 'app1', model: 'runs' });
    const subscribed = await registered(w, 'd1');
    const unregistered = await connect();

    await NexxusDevice.addSubscription('d1', connectionIdOf(subscribed), sub());
    await waitFor(() => w.wsToNexxusClientMap.size === 2, 'both connections to be tracked');

    // What Redis holds at the moment it closes.
    let atRedisClose: { device: any; routes: Set<string> } | undefined;

    h.redis.close = async () => {
      atRedisClose = { device: structuredClone(storedDevice('d1')), routes: await sub().getAllDevices() };
    };

    const closes = Promise.all([ closeOf(subscribed), closeOf(unregistered) ]);

    await w.close();
    workers.length = 0;

    expect(await closes).toEqual([
      { code: 1012, reason: 'service_restart' },
      { code: 1012, reason: 'service_restart' },
    ]);
    expect(atRedisClose?.device.connections).toEqual({});
    expect(atRedisClose?.routes).toEqual(new Set());
  });

  it('cuts off a connection whose client does not answer the close in time', async () => {
    const cls = NexxusWebsocketsTransportWorker as unknown as { DISCONNECT_ALL_GRACE_MS: number };
    const grace = cls.DISCONNECT_ALL_GRACE_MS;
    const w = await build();
    const client = await registered(w, 'd1');

    // Stops reading, so the server's close frame is never answered.
    client.pause();
    cls.DISCONNECT_ALL_GRACE_MS = 50;

    try {
      await w.close();
    } finally {
      cls.DISCONNECT_ALL_GRACE_MS = grace;
    }

    workers.length = 0;

    expect(logger.has('info', /Cutting off 1 connection\(s\) still open after 50 ms/)).toBe(true);
    expect(openConnections('d1')).toEqual([]);
  });
});

describe('NexxusWebsocketsTransportWorker losing the message queue', () => {
  /**
   * The slot queue goes with the message-queue connection, so nothing reaches
   * this node's devices until it is declared again.
   */
  it('ends every connection with 1012, and turns new ones away with 1013 until the slot queue is back', async () => {
    const w = await build();

    h.db.emit('connect');
    h.redis.emit('connect');

    const client = await registered(w, 'd1');
    const closed = closeOf(client);

    h.mq.emit('disconnect');

    expect(await closed).toEqual({ code: 1012, reason: 'service_restart' });
    await waitFor(() => openConnections('d1').length === 0, 'the connection to be torn down');

    const turnedAway = await connect();

    expect(await closeOf(turnedAway)).toEqual({ code: 1013, reason: 'try_again_later' });

    h.mq.emit('connect');

    await waitFor(() => !w.isSlotQueueLost, 'the slot queue to be declared again');
    expect(mqState.createdQueues).toEqual([ 'websockets-transport_0', 'websockets-transport_0' ]);

    // Taking connections again.
    await registered(w, 'd2');
  });

  /**
   * Waiting for every connection instead would wait for ones that arrive after
   * the slot queue is back, perhaps for good, and keep the ended clients
   * around meanwhile.
   */
  it('waits only for the connections it ended, not for one that arrives meanwhile', async () => {
    const cls = NexxusWebsocketsTransportWorker as unknown as { DISCONNECT_ALL_GRACE_MS: number };
    const grace = cls.DISCONNECT_ALL_GRACE_MS;
    const w = await build();
    const client = await registered(w, 'd1');

    // Holds its connection open until it is cut off.
    client.pause();
    cls.DISCONNECT_ALL_GRACE_MS = 50;

    try {
      const ended = w.disconnectAllDevices('service_restart');
      const newcomer = await connect();

      await ended;

      expect(newcomer.readyState).toBe(WebSocket.OPEN);
    } finally {
      cls.DISCONNECT_ALL_GRACE_MS = grace;
    }

    expect(openConnections('d1')).toEqual([]);
  });
});

/**
 * A token for `deviceId` minted `minutesAgo` minutes in the past. The app's
 * lifetime is one hour, so 50 minutes ago means it runs out 10 minutes from now.
 * Only `Date` is faked, and only around the mint.
 */
const tokenMintedAgo = (deviceId: string, minutesAgo: number): string => {
  vi.useFakeTimers({ toFake: [ 'Date' ] });
  vi.setSystemTime(Date.now() - minutesAgo * 60 * 1000);

  try {
    return tokenFor(deviceId);
  } finally {
    vi.useRealTimers();
  }
};

/**
 * Run `fn` as if it were `minutesAhead` minutes from now. Only `Date` is faked,
 * and only for the synchronous part of the call — which is where the expiry
 * check, the send and the close all happen.
 */
const asIfLater = <T>(minutesAhead: number, fn: () => T): T => {
  vi.useFakeTimers({ toFake: [ 'Date' ] });
  vi.setSystemTime(Date.now() + minutesAhead * 60 * 1000);

  try {
    return fn();
  } finally {
    vi.useRealTimers();
  }
};

const refreshAccessToken = (token: unknown) => JSON.stringify({ event: 'refresh_access_token', data: { token } });

/** Resolves with the code and reason the server closed `ws` with. */
const closeOf = (ws: WebSocket): Promise<{ code: number; reason: string }> =>
  new Promise(resolve => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));

describe('NexxusWebsocketsTransportWorker access-token refresh', () => {
  it('moves the connection onto a refreshed token without dropping it', async () => {
    const w = await build();
    const client = await registered(w, 'd1', tokenMintedAgo('d1', 50));
    const ack = nextFrame(client);

    client.send(refreshAccessToken(tokenFor('d1')));

    expect(await ack).toEqual({ event: 'refresh_access_token', data: { success: true } });

    // 30 minutes on: past the token it registered with, well inside the new one.
    const delivered = nextFrame(client);

    await asIfLater(30, () => w.sendToConnection('d1', connectionIdOf(client), CREATED));

    expect(await delivered).toMatchObject({ event: 'model_created' });
  });

  it('refuses a token for another device, and keeps the connection on the one it has', async () => {
    const w = await build();
    const client = await registered(w);
    const reply = nextFrame(client);

    client.send(refreshAccessToken(tokenFor('d2')));

    expect(await reply).toEqual({
      event: 'error',
      data: {
        message: 'Invalid token: Token names a different device than the one this connection registered as',
        code: 'INVALID_PARAMETERS',
      },
    });

    // Still registered, still receiving.
    const delivered = nextFrame(client);

    await w.sendToConnection('d1', connectionIdOf(client), CREATED);

    expect(await delivered).toMatchObject({ event: 'model_created' });
  });

  it('refuses an expired token', async () => {
    const w = await build();
    const client = await registered(w);
    const reply = nextFrame(client);

    client.send(refreshAccessToken(tokenMintedAgo('d1', 120)));

    expect(await reply).toEqual({
      event: 'error',
      data: { message: 'Token has expired — refresh it and send it again.', code: 'TOKEN_EXPIRED' },
    });
  });

  it('asks an unregistered connection to register first', async () => {
    await build();

    const client = await connect();
    const reply = nextFrame(client);

    client.send(refreshAccessToken(tokenFor('d1')));

    expect(await reply).toEqual({
      event: 'error',
      data: { message: 'Register before refreshing the access token.', code: 'INVALID_PARAMETERS' },
    });
  });
});

describe('NexxusWebsocketsTransportWorker ending a connection', () => {
  /**
   * A well-behaved client refreshes in place before expiry, so this only ever
   * catches one that didn't. It gets nothing past its token's lifetime.
   */
  it('disconnects a connection whose token has expired instead of delivering to it', async () => {
    const w = await build();
    const client = await registered(w, 'd1', tokenMintedAgo('d1', 50));
    const closed = closeOf(client);
    let delivered = false;

    client.on('message', () => { delivered = true; });

    await asIfLater(30, () => w.sendToConnection('d1', connectionIdOf(client), CREATED));

    expect(await closed).toEqual({ code: 4002, reason: 'token_expired' });
    expect(delivered).toBe(false);
    // Torn down like any other disconnect.
    await waitFor(() => openConnections('d1').length === 0, 'the connection to be torn down');
  });

  /** Each connection rests on its own access token. */
  it('disconnects only the connection whose token has expired', async () => {
    const w = await build();
    const stale = await registered(w, 'd1', tokenMintedAgo('d1', 50));
    const fresh = await registered(w);
    const closed = closeOf(stale);

    await asIfLater(30, () => w.sendToConnection('d1', connectionIdOf(stale), CREATED));

    expect(await closed).toEqual({ code: 4002, reason: 'token_expired' });
    await waitFor(() => openConnections('d1').length === 1, 'the stale connection to be torn down');
    expect(openConnections('d1')).toEqual([ connectionIdOf(fresh) ]);
    expect(fresh.readyState).toBe(WebSocket.OPEN);
  });

  it('disconnects every connection of a device on device_logout', async () => {
    const w = await build();
    const tab1 = await registered(w);
    const tab2 = await registered(w);
    const closed = Promise.all([ closeOf(tab1), closeOf(tab2) ]);

    await w.processMessage({ payload: { event: 'device_logout', deviceIds: [ 'd1' ] } });

    expect(await closed).toEqual([
      { code: 4001, reason: 'logged_out' },
      { code: 4001, reason: 'logged_out' },
    ]);
    await waitFor(() => openConnections('d1').length === 0, 'the connections to be torn down');
  });

  it('leaves everyone else alone on a device_logout for a device with no connection here', async () => {
    const w = await build();
    const bystander = await registered(w);
    let closed = false;

    bystander.on('close', () => { closed = true; });

    await expect(w.processMessage({ payload: { event: 'device_logout', deviceIds: [ 'ghost' ] } }))
      .resolves.toBeUndefined();

    expect(closed).toBe(false);
  });

  /**
   * A client that has just logged out may close its own socket while the
   * worker closes it too. Teardown must still run exactly once.
   */
  it('tears a connection down exactly once when both ends close it', async () => {
    const w = await build();
    const client = await registered(w);
    const unregister = vi.spyOn(w, 'unregisterConnection');
    const closed = closeOf(client);

    client.close();
    await w.disconnectDevice('d1', 'logged_out');
    await w.disconnectDevice('d1', 'logged_out');
    await closed;

    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the connection to be torn down');

    expect(unregister).toHaveBeenCalledTimes(1);
  });
});

describe('NexxusWebsocketsTransportWorker crash cleanup', () => {
  const sub = () => new NexxusRedisSubscription({ appId: 'app1', model: 'runs' });

  /** Device `id` as a crashed process left it: connections, by id, that are still routed on `runs`. */
  const leftBehind = async (id: string, connections: Record<string, string>): Promise<void> => {
    seedDevice(id, {
      connections: Object.fromEntries(Object.entries(connections).map(([ connectionId, transport ]) =>
        [ connectionId, { transport, type: 'volatile', subscriptions: [ sub().getKey() ], connectedAt: 'x' } ])),
    });

    for (const [ connectionId, transport ] of Object.entries(connections)) {
      await sub().addConnection(id, transport, connectionId);
    }
  };

  it('tears down the connection a client says it lost before the new one opens', async () => {
    await build();
    await leftBehind('d1', { lost: 'websockets-transport_9' });

    const client = await connect();
    const reply = nextFrame(client);

    client.send(register(tokenFor('d1'), 'lost'));

    const frame = await reply;

    expect(frame).toEqual(REGISTERED);
    expect(openConnections('d1')).toEqual([ frame.data.connectionId ]);
    expect(await sub().getAllDevices()).toEqual(new Set());
  });

  it('refuses a previousConnectionId that is not a connection id, and stays retryable', async () => {
    const w = await build();

    seedDevice('d1');

    const client = await connect();
    const refused = nextFrame(client);

    client.send(register(tokenFor('d1'), 'a|b'));

    expect(await refused).toEqual({ event: 'error', data: { message: 'Invalid previousConnectionId.', code: 'INVALID_PARAMETERS' } });

    const accepted = nextFrame(client);

    client.send(register(tokenFor('d1')));

    expect(await accepted).toEqual(REGISTERED);
    expect(w.registeredClients.size).toBe(1);
  });

  it('leaves a lost connection this node still holds to its own teardown', async () => {
    const w = await build();
    const still = await registered(w);
    const client = await connect();
    const reply = nextFrame(client);

    client.send(register(tokenFor('d1'), connectionIdOf(still)));

    expect(await reply).toEqual(REGISTERED);
    expect(openConnections('d1')).toContain(connectionIdOf(still));
  });

  /**
   * The process on this slot crashed, and was restarted on the same slot. Its
   * predecessor's connections are still routed here, so events for them
   * arrive: each one is torn down the first time one does.
   */
  it('tears down a dead connection the first time an event names it', async () => {
    const w = await build();

    await leftBehind('d1', { ghost: 'websockets-transport_0' });

    await w.processMessage({
      payload: { event: 'device_message', recipients: [ { deviceId: 'd1', connectionId: 'ghost' } ], events: [ CREATED ] },
    });

    await waitFor(() => openConnections('d1').length === 0, 'the dead connection to be torn down');
    expect(await sub().getAllDevices()).toEqual(new Set());
  });

  it('tears down, when a device registers, its connections left on this queue', async () => {
    const w = await build();

    await leftBehind('d1', { ghost: 'websockets-transport_0', elsewhere: 'websockets-transport_9' });

    const client = await registered(w);

    await waitFor(() => !openConnections('d1').includes('ghost'), 'the dead connection to be torn down');
    expect(openConnections('d1').sort()).toEqual([ connectionIdOf(client), 'elsewhere' ].sort());
  });

  /**
   * Two registrations of one device on this node, the second reading the
   * device after the first has written its entry. The first is held from
   * before it wrote it, so the second doesn't take it for dead.
   */
  it('doesn\'t take a connection still registering here for dead', async () => {
    const w = await build();

    seedDevice('d1');

    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const open = NexxusDevice.openConnection.bind(NexxusDevice);

    // Holds the first registration just after its entry is written.
    vi.spyOn(NexxusDevice, 'openConnection').mockImplementationOnce(async (...args) => {
      const opened = await open(...args);

      await gate;

      return opened;
    });

    const first = await connect();
    const firstReply = nextFrame(first);

    first.send(register(tokenFor('d1')));
    await waitFor(() => openConnections('d1').length === 1, 'the first entry to be written');

    await registered(w);
    // Time for the second registration's sweep to act, rightly or not.
    await new Promise(resolve => setTimeout(resolve, 20));

    release();

    expect(await firstReply).toEqual(REGISTERED);
    expect(openConnections('d1')).toHaveLength(2);
    expect(w.registeredClients.size).toBe(2);
  });
});

describe('NexxusWebsocketsTransportWorker connection cap', () => {
  /** Load the application again, letting each device hold `maxPerDevice` connections at once. */
  const capAt = (maxPerDevice: number): void => {
    app = new NexxusApplication({
      id: 'app1', type: 'application', signingSecret: SIGNING_SECRET, name: 'A',
      schema: { runs: { fields: { note: { type: 'string' } } } },
      connections: { maxPerDevice },
    } as never);
    (NexxusBaseWorker as any).loadedApps.set('app1', app);
  };

  /** Long enough for two connections not to open in the same millisecond. */
  const tick = () => new Promise(resolve => setTimeout(resolve, 5));

  it('closes the oldest connection with 4003 when a registration takes the device over its cap', async () => {
    const w = await build();

    capAt(2);

    const oldest = await registered(w);
    const evicted = closeOf(oldest);

    await tick();

    const older = await registered(w);

    await tick();

    const newest = await registered(w);

    expect(await evicted).toEqual({ code: 4003, reason: 'evicted' });
    await waitFor(() => w.registeredClients.size === 2, 'the evicted connection to be forgotten');
    expect(openConnections('d1').sort()).toEqual([ connectionIdOf(older), connectionIdOf(newest) ].sort());
    expect(older.readyState).toBe(WebSocket.OPEN);
    expect(newest.readyState).toBe(WebSocket.OPEN);
  });

  it('evicts a connection on another node through that node\'s queue', async () => {
    const w = await build();

    capAt(1);
    seedDevice('d1', {
      connections: {
        far: { transport: 'websockets-transport_9', type: 'volatile', subscriptions: [], connectedAt: new Date(Date.now() - 1000).toISOString() },
      },
    });

    const client = await registered(w);

    await waitFor(() => mqState.published.length === 1, 'the eviction message');
    expect(mqState.published[0]).toMatchObject({
      queue: 'websockets-transport_9',
      message: { event: 'connection_evicted', connections: [ { deviceId: 'd1', connectionId: 'far' } ] },
    });
    expect(openConnections('d1')).toEqual([ connectionIdOf(client) ]);
  });

  it('closes a connection another node evicted with 4003, and only that one', async () => {
    const w = await build();
    const evicted = await registered(w);
    const kept = await registered(w);
    const closed = closeOf(evicted);

    await w.processMessage({
      payload: { event: 'connection_evicted', connections: [ { deviceId: 'd1', connectionId: connectionIdOf(evicted) } ] },
    });

    expect(await closed).toEqual({ code: 4003, reason: 'evicted' });
    await waitFor(() => w.registeredClients.size === 1, 'the evicted connection to be forgotten');
    expect(kept.readyState).toBe(WebSocket.OPEN);
  });

  it('leaves everyone alone on a connection_evicted for a connection it doesn\'t hold', async () => {
    const w = await build();
    const bystander = await registered(w);
    let closed = false;

    bystander.on('close', () => { closed = true; });

    await expect(w.processMessage({
      payload: { event: 'connection_evicted', connections: [ { deviceId: 'd1', connectionId: 'ghost' } ] },
    })).resolves.toBeUndefined();

    expect(closed).toBe(false);
    expect(logger.has('debug', /No connection "ghost" of device ID: "d1" to end \(evicted\)/)).toBe(true);
  });

  /**
   * Another node can read a connection's entry, and evict it, before the
   * registration that wrote it has finished.
   */
  it('closes a connection evicted while it is still registering', async () => {
    const w = await build();

    seedDevice('d1');

    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const open = NexxusDevice.openConnection.bind(NexxusDevice);

    // Holds the registration just after its entry is written.
    vi.spyOn(NexxusDevice, 'openConnection').mockImplementationOnce(async (...args) => {
      const opened = await open(...args);

      await gate;

      return opened;
    });

    const client = await connect();
    const closed = closeOf(client);

    client.send(register(tokenFor('d1')));
    await waitFor(() => openConnections('d1').length === 1, 'its entry to be written');

    await w.processMessage({
      payload: { event: 'connection_evicted', connections: [ { deviceId: 'd1', connectionId: openConnections('d1')[0] } ] },
    });

    release();

    expect(await closed).toEqual({ code: 4003, reason: 'evicted' });
    await waitFor(() => w.wsToNexxusClientMap.size === 0, 'the connection to be torn down');
    expect(openConnections('d1')).toEqual([]);
  });
});

describe('NexxusWebsocketsTransportWorker registration after a session ends', () => {
  /**
   * A logged-out device keeps an access token that is valid until it expires.
   * Registration refusing it is what stops the device reconnecting — on this
   * node or any other — after a logout closed its socket.
   */
  it('refuses a device whose session has ended or expired', async () => {
    await build();

    for (const session of [ undefined, { hash: 'h', expiresAt: Math.floor(Date.now() / 1000) - 1 } ]) {
      seedDevice('d1', { session });

      const client = await connect();
      const reply = nextFrame(client);

      client.send(register(tokenFor('d1')));

      expect(await reply).toEqual({
        event: 'error',
        data: { message: 'The session this token belongs to has ended.', code: 'SESSION_ENDED' },
      });
    }
  });

  /**
   * The session was alive when the token was checked, then a logout ended it
   * before the connection opened. The logout read the device after ending the
   * session, so it can't know about this connection: it must not open.
   */
  it('refuses a device whose session a logout ends mid-registration', async () => {
    const w = await build();

    seedDevice('d1');

    const client = await connect();
    const reply = nextFrame(client);

    // The logout, landing just before the device goes online.
    h.redisClient.beforeEval = () => {
      h.redisClient.beforeEval = null;
      delete storedDevice('d1').session;
    };

    client.send(register(tokenFor('d1')));

    expect(await reply).toEqual({
      event: 'error',
      data: { message: 'The session this token belongs to has ended.', code: 'SESSION_ENDED' },
    });
    expect(w.registeredClients.size).toBe(0);
    expect(openConnections('d1')).toEqual([]);
  });
});
