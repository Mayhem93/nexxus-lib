import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NexxusTransportManagerWorker, NexxusBaseWorker, NexxusWorkerUnsupportedEventException } from '@mayhem93/nexxus-worker-lib';
import { NexxusApplication, NexxusFilterQuery, NEXXUS_PREFIX_LC } from '@mayhem93/nexxus-core-lib';
import { NexxusDevice, NexxusRedisSubscription, type NexxusSubscriptionChannel } from '@mayhem93/nexxus-redis';
import { makeHarness, logger, mqState, resetWorkerStatics, type WorkerHarness } from './harness';

const workers: NexxusTransportManagerWorker[] = [];
let h: WorkerHarness;

beforeEach(async () => {
  resetWorkerStatics(NexxusBaseWorker);
  h = await makeHarness();
});

afterEach(async () => {
  for (const w of workers) await w.close().catch(() => {});
  workers.length = 0;
});

const tm = (): any => {
  const w = new NexxusTransportManagerWorker(h.services);

  workers.push(w);

  return w;
};

/* --- fixtures --------------------------------------------------------- */
/** Two distinct transport-worker queues, as they appear in a `deviceId|transport` member. */
const T1 = 'websockets-transport_1';
const T2 = 'websockets-transport_2';

const SCHEMA = {
  runs: {
    fields: {
      title: { type: 'string' },
      count: { type: 'int', filterable: true },
      status: { type: 'string', filterable: true },
    },
  },
};

const AUTH = { strategies: { local: {} }, userDetailSchema: { default: {} } };

/** Register an app in the worker's shared registry. `auth` makes `userId` a filterable field. */
const loadApp = (opts: { auth?: boolean } = {}): NexxusApplication => {
  const app = new NexxusApplication({
    id: 'app1', type: 'application', signingSecret: 's', name: 'A', schema: SCHEMA,
    ...(opts.auth ? { auth: AUTH } : {}),
  } as never);

  (NexxusBaseWorker as any).loadedApps.set('app1', app);

  return app;
};

const filterOn = (query: Record<string, unknown>, opts: { auth?: boolean } = {}): NexxusFilterQuery =>
  new NexxusFilterQuery(query as never, {
    ...SCHEMA.runs.fields,
    ...(opts.auth ? { userId: { type: 'string', required: true, filterable: true } } : {}),
  } as never);

/**
 * Subscribe a connection of a device through the REAL subscription model, so
 * the partition set, partition index, scope registry and filter registry are
 * all written exactly as the API writes them. The connection is
 * `<deviceId>-c1` unless named. Returns the channel key the TM should report
 * back.
 */
const subscribe = async (
  channel: NexxusSubscriptionChannel,
  deviceId: string,
  transport: string = T1,
  connectionId: string = `${deviceId}-c1`
): Promise<string> => {
  const sub = new NexxusRedisSubscription(channel);

  await sub.addConnection(deviceId, transport, connectionId);

  return sub.getKey();
};

/** The device each recipient of a `device_message` belongs to. */
const recipientDevice = (recipient: { deviceId: string }): string => recipient.deviceId;

/** The scope-registry HASH the TM reads to decide which patterns are worth a lookup. */
const scopeRegistryKey = (model = 'runs') => `${NEXXUS_PREFIX_LC}:subscription-scopes:app1:${model}`;

/** A new record, as the Writer passes it on. */
const createdRecord = (over: Record<string, unknown> = {}) =>
  ({ id: 'r1', appId: 'app1', type: 'runs', title: 'hello', count: 5, status: 'active', ...over });

/** A `model_created` with the records `overs` tweak: one, unless several are given. */
const created = (...overs: Array<Record<string, unknown>>) => ({
  payload: { event: 'model_created', data: (overs.length > 0 ? overs : [ {} ]).map(createdRecord) },
});

/** An updated record, as the Writer passes it on: `over` tweaks the record, `partial` what was read back after the write. */
const updatedRecord = (over: Record<string, unknown> = {}, partial: Record<string, unknown> = {}) => ({
  id: 'r1', type: 'runs', appId: 'app1', version: 7,
  patches: [ { op: 'replace', path: [ 'title' ], value: [ 'new title' ] } ],
  partialModel: { title: 'new title', count: 5, status: 'active', ...partial },
  ...over,
});

const updated = (...records: Array<Record<string, unknown>>) => ({
  payload: { event: 'model_updated', data: records.length > 0 ? records : [ updatedRecord() ] },
});

/** A deleted record, as the Writer passes it on: `over` tweaks the identity, `partial` the filterable fields read back before it. */
const deletedRecord = (over: Record<string, unknown> = {}, partial: Record<string, unknown> = {}) =>
  ({ id: 'r1', appId: 'app1', type: 'runs', ...over, partialModel: partial });

const deleted = (over: Record<string, unknown> = {}, partial: Record<string, unknown> = {}) => ({
  payload: { event: 'model_deleted', data: [ deletedRecord(over, partial) ] },
});

/** Every publish that landed on `queue`. */
const onQueue = (queue: string) => mqState.published.filter(p => p.queue === queue);

/** A request sent by connection `d1-c1` of device `d1`: the connection `subscribe` gives d1 by default. */
const ORIGIN = 'req-1|d1|d1-c1';

/** `message` as sent for the request `origin` names, with `extra` on it. */
const from = (message: { payload: Record<string, unknown> }, origin = ORIGIN, extra: Record<string, unknown> = {}) =>
  ({ payload: { ...message.payload, origin, ...extra } });

/** Device `deviceId` in Redis, with connection `connectionId` open on `transport`. */
const openConnection = (deviceId: string, connectionId: string, transport: string = T1): void => {
  h.redisClient.store.set(NexxusDevice.getKey(deviceId), {
    type: 'json',
    value: {
      id: deviceId, appId: 'app1', name: 'D',
      connections: { [connectionId]: { transport, type: 'volatile', subscriptions: [], connectedAt: new Date().toISOString() } },
    },
  } as never);
};

/** A `request_failed` for the request `ORIGIN` names. */
const requestFailed = (reason: string, message: string) => ({ event: 'request_failed', origin: ORIGIN, reason, message });

describe('NexxusTransportManagerWorker event dispatch', () => {
  it('fails an event it does not handle with a terminal error, so it is dead-lettered', async () => {
    const err = await tm().processMessage({ payload: { event: 'model_exploded' } })
      .catch((e: unknown) => e) as NexxusWorkerUnsupportedEventException;

    expect(err).toBeInstanceOf(NexxusWorkerUnsupportedEventException);
    expect(err.terminal).toBe(true);
    expect(err.message).toBe('The Transport Manager doesn\'t handle "model_exploded" events');
    expect(mqState.published).toHaveLength(0);
  });

  it('warns and publishes nothing when the app is not loaded', async () => {
    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await tm().processMessage(created());

    expect(logger.has('warning', /Application not found for appId: "app1"/)).toBe(true);
    expect(mqState.published).toHaveLength(0);
  });

  it('publishes nothing when nobody subscribed to the model at any scope', async () => {
    loadApp();

    await tm().processMessage(created());

    expect(mqState.published).toHaveLength(0);
  });
});

describe('NexxusTransportManagerWorker model_created', () => {
  it('notifies an unfiltered subscriber on its own transport queue', async () => {
    loadApp();

    const channelKey = await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await tm().processMessage(created());

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].queue).toBe(T1);
    expect(mqState.published[0].message).toEqual({
      event: 'device_message',
      recipients: [ { deviceId: 'd1', connectionId: 'd1-c1' } ],
      events: [ {
        event: 'model_created',
        model: createdRecord(),
        metadata: { channels: [ channelKey ] },
      } ],
    });
  });

  it('batches every device that matched the same channels into ONE message', async () => {
    loadApp();

    const channelKey = await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await subscribe({ appId: 'app1', model: 'runs' }, 'd2');
    await subscribe({ appId: 'app1', model: 'runs' }, 'd3');

    await tm().processMessage(created());

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.recipients.map(recipientDevice).sort()).toEqual([ 'd1', 'd2', 'd3' ]);
    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ channelKey ]);
  });

  it('splits devices that matched DIFFERENT channels into separate messages', async () => {
    loadApp();

    const appChannel = await subscribe({ appId: 'app1', model: 'runs' }, 'd1');
    const idChannel = await subscribe({ appId: 'app1', model: 'runs', modelId: 'r1' }, 'd2');

    await tm().processMessage(created());

    const messages = onQueue(T1);

    expect(messages).toHaveLength(2);
    expect(messages.map(m => [ m.message.recipients.map(recipientDevice), m.message.events[0].metadata.channels ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      [ [ 'd1' ], [ appChannel ] ],
      [ [ 'd2' ], [ idChannel ] ],
    ]);
  });

  it('merges every channel a single device matched on into that device\'s one message', async () => {
    loadApp();

    const appChannel = await subscribe({ appId: 'app1', model: 'runs' }, 'd1');
    const idChannel = await subscribe({ appId: 'app1', model: 'runs', modelId: 'r1' }, 'd1');

    await tm().processMessage(created());

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.recipients.map(recipientDevice)).toEqual([ 'd1' ]);
    expect(mqState.published[0].message.events[0].metadata.channels.sort())
      .toEqual([ appChannel, idChannel ].sort());
  });

  it('addresses each connection of a device on its own, in one message per transport', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1', T1, 'tab1');
    await subscribe({ appId: 'app1', model: 'runs' }, 'd1', T1, 'tab2');
    await subscribe({ appId: 'app1', model: 'runs' }, 'd1', T2, 'tab3');

    await tm().processMessage(created());

    expect(onQueue(T1).map(m => m.message.recipients)).toEqual([ [
      { deviceId: 'd1', connectionId: 'tab1' },
      { deviceId: 'd1', connectionId: 'tab2' },
    ] ]);
    expect(onQueue(T2).map(m => m.message.recipients)).toEqual([ [ { deviceId: 'd1', connectionId: 'tab3' } ] ]);
  });

  it('publishes to each transport queue the matched devices live on', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1', T1);
    await subscribe({ appId: 'app1', model: 'runs' }, 'd2', T2);

    await tm().processMessage(created());

    expect(onQueue(T1).map(m => m.message.recipients.map(recipientDevice))).toEqual([ [ 'd1' ] ]);
    expect(onQueue(T2).map(m => m.message.recipients.map(recipientDevice))).toEqual([ [ 'd2' ] ]);
  });

  it('notifies a filtered subscriber when the new model matches its filter', async () => {
    loadApp();

    const filter = filterOn({ status: 'active' });
    const filteredKey = await subscribe({ appId: 'app1', model: 'runs', filter }, 'd1');

    await tm().processMessage(created({ status: 'active' }));

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ filteredKey ]);
    expect(filteredKey).toMatch(/:filter:[0-9a-f]{16}$/);
  });

  it('skips a filtered subscriber when the new model does not match its filter', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs', filter: filterOn({ status: 'archived' }) }, 'd1');

    await tm().processMessage(created({ status: 'active' }));

    expect(mqState.published).toHaveLength(0);
  });

  it('skips a scope pattern that has no entry in the scope registry', async () => {
    loadApp();

    const appChannel = await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await subscribe({ appId: 'app1', model: 'runs', modelId: 'r1' }, 'd2');

    // Drop just the `id:r1` scope. Its devices are still in Redis, but the TM
    // must not go looking for them.
    await h.redisClient.hDel(scopeRegistryKey(), 'id:r1');

    await tm().processMessage(created());

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.recipients.map(recipientDevice)).toEqual([ 'd1' ]);
    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ appChannel ]);
  });

  it('does not resolve the model schema for a channel with no filtered subscriber', async () => {
    const app = loadApp();
    const spy = vi.spyOn(app, 'getAppModelSchema');

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await tm().processMessage(created());

    expect(mqState.published).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('skips a stored filter that no longer compiles, and still notifies everyone else', async () => {
    loadApp();

    // Stored while `runs` still declared `priority`; the schema no longer does.
    const stale = new NexxusFilterQuery({ priority: 'high' } as never, {
      ...SCHEMA.runs.fields,
      priority: { type: 'string', filterable: true },
    } as never);

    await subscribe({ appId: 'app1', model: 'runs', filter: stale }, 'd1');

    const appChannel = await subscribe({ appId: 'app1', model: 'runs' }, 'd2');

    await tm().processMessage(created());

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.recipients.map(recipientDevice)).toEqual([ 'd2' ]);
    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ appChannel ]);
    expect(logger.has('warning', /Skipping stored filter ".+" on channel/)).toBe(true);
  });

  it('resolves the model schema once, however many filters it has to compile', async () => {
    const app = loadApp();
    const spy = vi.spyOn(app, 'getAppModelSchema');

    await subscribe({ appId: 'app1', model: 'runs', filter: filterOn({ status: 'active' }) }, 'd1');
    await subscribe({ appId: 'app1', model: 'runs', filter: filterOn({ count: 5 }) }, 'd2');
    await subscribe({ appId: 'app1', model: 'runs', modelId: 'r1', filter: filterOn({ status: 'active' }) }, 'd3');

    await tm().processMessage(created());

    expect(mqState.published).toHaveLength(3);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('NexxusTransportManagerWorker messages with several records', () => {
  it('tells a connection about every change of the message in ONE message, in the request\'s order', async () => {
    loadApp();

    const channelKey = await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await tm().processMessage(created({ id: 'r1' }, { id: 'r2' }, { id: 'r3' }));

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.events).toEqual([ 'r1', 'r2', 'r3' ].map(id => ({
      event: 'model_created', model: createdRecord({ id }), metadata: { channels: [ channelKey ] },
    })));
  });

  it('gives connections that get different changes a message each', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');
    await subscribe({ appId: 'app1', model: 'runs', modelId: 'r2' }, 'd2');

    await tm().processMessage(created({ id: 'r1' }, { id: 'r2' }));

    expect(onQueue(T1).map(m => [ m.message.recipients.map(recipientDevice), m.message.events.map((e: any) => e.model.id) ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      [ [ 'd1' ], [ 'r1', 'r2' ] ],
      [ [ 'd2' ], [ 'r2' ] ],
    ]);
  });

  it('tests each record against filtered subscriptions on its own', async () => {
    loadApp();

    const filteredKey = await subscribe({ appId: 'app1', model: 'runs', filter: filterOn({ status: 'archived' }) }, 'd1');

    await tm().processMessage(updated(
      updatedRecord({ id: 'r1' }, { status: 'active' }),
      updatedRecord({ id: 'r2' }, { status: 'archived' })
    ));

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.events.map((e: any) => [ e.model.id, e.metadata.channels ])).toEqual([
      [ 'r2', [ filteredKey ] ],
    ]);
  });

  it('reads each channel once for the whole message', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');
    await subscribe({ appId: 'app1', model: 'runs', filter: filterOn({ status: 'active' }) }, 'd2');

    const scopes = vi.spyOn(NexxusRedisSubscription, 'getActiveScopes');
    const filters = vi.spyOn(NexxusRedisSubscription, 'getAllFilters');
    const devices = vi.spyOn(NexxusRedisSubscription.prototype, 'getAllDevices');

    try {
      await tm().processMessage(created({ id: 'r1' }, { id: 'r2' }, { id: 'r3' }));

      expect(scopes).toHaveBeenCalledTimes(1);
      expect(filters).toHaveBeenCalledTimes(1);
      // The model's channel, and its one filtered channel.
      expect(devices).toHaveBeenCalledTimes(2);
    } finally {
      scopes.mockRestore();
      filters.mockRestore();
      devices.mockRestore();
    }
  });

  it('logs one line per transport for the whole message', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await tm().processMessage(from(created({ id: 'r1' }, { id: 'r2' })));

    const lines = logger.entries.filter(e => /^Notifying/.test(e.message));

    expect(lines.map(e => e.message)).toEqual([
      `Notifying 1 connection(s) about 2 change(s) via transport: "${T1}" in 1 message(s)`,
    ]);
    expect(lines[0]!.attributes).toMatchObject({ requestId: 'req-1', event: 'model_created' });
  });
});

describe('NexxusTransportManagerWorker model_updated', () => {
  it('publishes the hoisted model identity, the patch ops and the post-update version', async () => {
    loadApp();

    const channelKey = await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await tm().processMessage(updated());

    expect(mqState.published[0].queue).toBe(T1);
    expect(mqState.published[0].message).toEqual({
      event: 'device_message',
      recipients: [ { deviceId: 'd1', connectionId: 'd1-c1' } ],
      events: [ {
        event: 'model_updated',
        model: { id: 'r1', type: 'runs', appId: 'app1', userId: undefined, version: 7 },
        patches: [ { op: 'replace', path: [ 'title' ], value: [ 'new title' ] } ],
        metadata: { channels: [ channelKey ] },
      } ],
    });
  });

  it('passes every patch of the record on, in order', async () => {
    loadApp();
    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    const patches = [
      { op: 'replace', path: [ 'title' ], value: [ 'new title' ] },
      { op: 'incr', path: [ 'count' ], value: [ 2 ] },
      { op: 'replace', path: [ 'updatedAt' ], value: [ 1700000000 ] },
    ];

    await tm().processMessage(updated(updatedRecord({ patches })));

    expect(mqState.published[0].message.events[0].patches).toEqual(patches);
  });

  it('matches a filter on the identity, which the partial model does not repeat', async () => {
    loadApp({ auth: true });

    const filteredKey = await subscribe(
      { appId: 'app1', model: 'runs', filter: filterOn({ userId: 'u1' }, { auth: true }) }, 'd1'
    );

    // The owner rides on the record only.
    await tm().processMessage(updated(updatedRecord({ userId: 'u1' })));

    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ filteredKey ]);
  });

  it('matches a filtered subscription against the record as it is after the update', async () => {
    loadApp();

    const filteredKey = await subscribe(
      { appId: 'app1', model: 'runs', filter: filterOn({ status: 'archived' }) }, 'd1'
    );

    await tm().processMessage(updated(updatedRecord({}, { status: 'archived' })));

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ filteredKey ]);
  });

  it('reuses one identity and patch list across recipients on different channels', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');
    await subscribe({ appId: 'app1', model: 'runs', modelId: 'r1' }, 'd2');

    await tm().processMessage(updated());

    const messages = onQueue(T1);

    expect(messages).toHaveLength(2);
    expect(messages[0].message.events[0].model).toEqual(messages[1].message.events[0].model);
    expect(messages[0].message.events[0].patches).toEqual(messages[1].message.events[0].patches);
    expect(messages[0].message.events[0].metadata.channels)
      .not.toEqual(messages[1].message.events[0].metadata.channels);
  });

  it('carries the userId through to the channel scope and the model identity', async () => {
    loadApp({ auth: true });

    const userChannel = await subscribe({ appId: 'app1', model: 'runs', userId: 'u1' }, 'd1');

    await tm().processMessage(updated(updatedRecord({ userId: 'u1' })));

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.events[0].model).toMatchObject({ userId: 'u1' });
    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ userChannel ]);
  });

  it('warns and publishes nothing when the app is not loaded', async () => {
    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await tm().processMessage(updated());

    expect(logger.has('warning', /Application not found for appId: "app1"/)).toBe(true);
    expect(mqState.published).toHaveLength(0);
  });
});

describe('NexxusTransportManagerWorker model_deleted', () => {
  it('publishes the deleted model\'s identity to its subscribers, not the fields it was matched on', async () => {
    loadApp();

    const channelKey = await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await tm().processMessage(deleted({}, { count: 3, status: 'active' }));

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message).toEqual({
      event: 'device_message',
      recipients: [ { deviceId: 'd1', connectionId: 'd1-c1' } ],
      events: [ {
        event: 'model_deleted',
        model: { id: 'r1', appId: 'app1', type: 'runs' },
        metadata: { channels: [ channelKey ] },
      } ],
    });
  });

  it('notifies a filtered subscriber whose filter only reads identity fields', async () => {
    loadApp({ auth: true });

    const filteredKey = await subscribe(
      { appId: 'app1', model: 'runs', filter: filterOn({ userId: 'u1' }, { auth: true }) }, 'd1'
    );

    await tm().processMessage(deleted({ userId: 'u1' }));

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ filteredKey ]);
  });

  it('notifies a filtered subscriber whose filter matched the record as it was before the delete', async () => {
    loadApp();

    const filteredKey = await subscribe(
      { appId: 'app1', model: 'runs', filter: filterOn({ status: 'active' }) }, 'd1'
    );

    await tm().processMessage(deleted({}, { count: 3, status: 'active' }));

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ filteredKey ]);
  });

  it('matches a filter on a universal field, such as createdAt', async () => {
    loadApp();

    const filteredKey = await subscribe(
      { appId: 'app1', model: 'runs', filter: filterOn({ createdAt: { gte: 100 } }) }, 'd1'
    );

    await tm().processMessage(deleted({}, { createdAt: 150 }));

    expect(mqState.published[0].message.events[0].metadata.channels).toEqual([ filteredKey ]);
  });

  it('skips a filtered subscriber whose filter did not match the record', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs', filter: filterOn({ status: 'active' }) }, 'd1');

    await tm().processMessage(deleted({}, { count: 3, status: 'archived' }));

    expect(mqState.published).toHaveLength(0);
  });
});

describe('NexxusTransportManagerWorker request outcomes', () => {
  it('puts the origin on the message that reaches the connection that sent the request, and on no other', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');
    await subscribe({ appId: 'app1', model: 'runs', modelId: 'r1' }, 'd2');

    await tm().processMessage(from(created()));

    const messages = onQueue(T1).map(m => m.message);

    expect(messages).toHaveLength(2);
    expect(messages.map(m => [ m.recipients.map(recipientDevice), m.origin ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      [ [ 'd1' ], ORIGIN ],
      [ [ 'd2' ], undefined ],
    ]);
  });

  it('publishes the message for the connection that sent the request once the others are', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');
    await subscribe({ appId: 'app1', model: 'runs', modelId: 'r1' }, 'd2');

    await tm().processMessage(from(created()));

    expect(mqState.published.map(p => p.message.recipients.map(recipientDevice))).toEqual([ [ 'd2' ], [ 'd1' ] ]);
  });

  it('names the items that went through on that message, when the request names them', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    await tm().processMessage(from(created({ id: 'r1' }, { id: 'r3' }), ORIGIN, { items: [ 0, 2 ] }));

    expect(mqState.published).toHaveLength(1);
    expect(mqState.published[0].message).toMatchObject({ origin: ORIGIN, items: [ 0, 2 ] });
    expect(mqState.published[0].message.events).toHaveLength(2);
  });

  it.each([
    [ 'model_created', created() ],
    [ 'model_updated', updated() ],
    [ 'model_deleted', deleted() ],
  ])('sends the transport of the connection that sent a %s a message with no recipients, when no other reaches it', async (_event, message) => {
    loadApp();
    openConnection('d1', 'd1-c1', T2);

    await subscribe({ appId: 'app1', model: 'runs' }, 'd2');

    await tm().processMessage(from(message));

    expect(onQueue(T2).map(m => m.message)).toEqual([ {
      event: 'device_message',
      recipients: [],
      events: [],
      origin: ORIGIN,
    } ]);
    expect(onQueue(T1).map(m => m.message.origin)).toEqual([ undefined ]);
  });

  it('sends it even when nobody subscribed to the model', async () => {
    loadApp();
    openConnection('d1', 'd1-c1');

    await tm().processMessage(from(created()));

    expect(mqState.published.map(p => [ p.queue, p.message.recipients, p.message.origin ])).toEqual([ [ T1, [], ORIGIN ] ]);
  });

  it('sends no such message when the connection that sent the request is gone, or the request came without one', async () => {
    loadApp();
    openConnection('d1', 'another-connection');

    await tm().processMessage(from(created()));
    await tm().processMessage(from(created(), 'req-1|d1|'));

    expect(mqState.published).toHaveLength(0);
  });

  it('passes a request_failed on to the transport holding the connection that sent the request', async () => {
    openConnection('d1', 'd1-c1', T2);

    await tm().processMessage({ payload: requestFailed('not_found', 'Model instance with ID "r1" not found') });

    expect(mqState.published.map(p => [ p.queue, p.message ])).toEqual([
      [ T2, requestFailed('not_found', 'Model instance with ID "r1" not found') ],
    ]);
  });

  it('passes a request_failed naming items on as it is', async () => {
    openConnection('d1', 'd1-c1');

    const failed = {
      event: 'request_failed', origin: ORIGIN,
      items: [ { index: 1, reason: 'not_found', message: 'x' }, { index: 2, reason: 'invalid', message: 'y' } ],
    };

    await tm().processMessage({ payload: failed });

    expect(mqState.published.map(p => p.message)).toEqual([ failed ]);
    expect(logger.has('info', /Telling the connection that sent request "req-1" it failed: not_found, invalid/)).toBe(true);
  });

  it('drops a request_failed whose connection is gone, or that names none', async () => {
    await tm().processMessage({ payload: requestFailed('not_found', 'x') });
    await tm().processMessage({ payload: { ...requestFailed('not_found', 'x'), origin: 'req-1||' } });

    expect(mqState.published).toHaveLength(0);
    expect(logger.has('warning', /Dropped a request_failed with no connection to tell, from origin "req-1\|\|"/)).toBe(true);
  });

  it('fails a request_failed it could not pass on, so it is retried', async () => {
    openConnection('d1', 'd1-c1');
    vi.spyOn(h.mq, 'publishMessage').mockRejectedValueOnce(new Error('broker down'));

    await expect(tm().processMessage({ payload: requestFailed('error', 'x') })).rejects.toThrow('broker down');
  });
});

describe('NexxusTransportManagerWorker onDeadLetter', () => {
  it('tells the connection that sent a request that subscribers were not told: not_notified', async () => {
    openConnection('d1', 'd1-c1', T2);

    await tm().onDeadLetter(from(created()), new Error('broker down'), 'retries_exhausted');

    expect(mqState.published.map(p => [ p.queue, p.message ])).toEqual([
      [ T2, requestFailed('not_notified', 'Subscribers could not be told about the change.') ],
    ]);
    expect(logger.has('info', /Request "req-1" failed: not_notified/)).toBe(true);
  });

  it('names the items the message names, each not_notified', async () => {
    openConnection('d1', 'd1-c1');

    await tm().onDeadLetter(from(created({ id: 'r1' }, { id: 'r3' }), ORIGIN, { items: [ 0, 2 ] }), new Error('broker down'), 'retries_exhausted');

    expect(mqState.published.map(p => p.message)).toEqual([ {
      event: 'request_failed',
      origin: ORIGIN,
      items: [ 0, 2 ].map(index => ({ index, reason: 'not_notified', message: 'Subscribers could not be told about the change.' })),
    } ]);
  });

  it('tells nobody when the request came without a connection, or its connection is gone', async () => {
    await tm().onDeadLetter(from(updated(), 'req-1||'), new Error('x'), 'retries_exhausted');
    await tm().onDeadLetter(from(deleted()), new Error('x'), 'terminal');

    expect(mqState.published).toHaveLength(0);
  });

  it('tells nobody about a request_failed it gave up on', async () => {
    openConnection('d1', 'd1-c1');

    await tm().onDeadLetter({ payload: requestFailed('error', 'x') }, new Error('broker down'), 'retries_exhausted');

    expect(mqState.published).toHaveLength(0);
    expect(logger.has('info', /failed: not_notified/)).toBe(false);
  });
});

describe('NexxusTransportManagerWorker publish resilience', () => {
  /**
   * The Transport Manager writes nothing of its own, so retrying the event
   * repeats only the delivery. Swallowing the failure would lose the event.
   */
  it('fails the event when a fan-out publish is not confirmed, so it is retried', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');
    vi.spyOn(h.mq, 'publishMessage').mockRejectedValueOnce(new Error('broker down'));

    await expect(tm().processMessage(created())).rejects.toThrow('broker down');
  });

  it('still attempts every transport when one publish fails', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1', T1);
    await subscribe({ appId: 'app1', model: 'runs' }, 'd2', T2);

    const publish = vi.spyOn(h.mq, 'publishMessage').mockRejectedValueOnce(new Error('broker down'));

    await expect(tm().processMessage(created())).rejects.toThrow('broker down');
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('does not tell the connection that sent the request it succeeded when another publish fails', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');
    await subscribe({ appId: 'app1', model: 'runs', modelId: 'r1' }, 'd2');

    const publish = vi.spyOn(h.mq, 'publishMessage').mockRejectedValueOnce(new Error('broker down'));

    await expect(tm().processMessage(from(created()))).rejects.toThrow('broker down');
    // Only d2's message was tried; d1's, carrying the origin, never was.
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('waits for the broker to confirm every fan-out publish before finishing', async () => {
    loadApp();

    await subscribe({ appId: 'app1', model: 'runs' }, 'd1');

    let confirm: () => void = () => {};
    const publish = vi.spyOn(h.mq, 'publishMessage').mockImplementationOnce(
      () => new Promise<void>(resolve => { confirm = resolve; })
    );

    let finished = false;
    const processing = tm().processMessage(created()).then(() => { finished = true; });

    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect(finished).toBe(false);

    confirm();
    await processing;

    expect(finished).toBe(true);
  });
});
