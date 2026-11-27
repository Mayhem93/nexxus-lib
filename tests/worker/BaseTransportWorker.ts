import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NexxusBaseTransportWorker, NexxusBaseWorker, NexxusWorkerUnsupportedEventException } from '@mayhem93/nexxus-worker-lib';
import { makeHarness, logger, mqState, resetWorkerStatics, type WorkerHarness } from './harness';

class FakeTransport extends NexxusBaseTransportWorker<any> {
  protected queueName: any = 'websockets-transport';
  protected nodeRole = 'websockets-transport';
  public order: string[] = [];
  public sent: Array<{ deviceId: string; connectionId: string; data: any }> = [];
  /** What the worker could rely on at the moment `beforeConsume` ran. */
  public atBeforeConsume: { available: boolean; consuming: boolean } | null = null;

  protected async beforeConsume(): Promise<void> {
    this.order.push('beforeConsume');
    this.atBeforeConsume = { available: this.isAvailable, consuming: mqState.consumed.length > 0 };
  }
  protected async initTransport(): Promise<void> { this.order.push('initTransport'); }
  protected async sendToConnection(deviceId: string, connectionId: string, data: any): Promise<void> {
    this.sent.push({ deviceId, connectionId, data });
  }

  public any(): any { return this; }
}

const workers: FakeTransport[] = [];
let h: WorkerHarness;

beforeEach(async () => {
  resetWorkerStatics(NexxusBaseWorker);
  h = await makeHarness();
});

afterEach(async () => {
  for (const w of workers) await w.close().catch(() => {});
  workers.length = 0;
});

const worker = (): FakeTransport => {
  const w = new FakeTransport(h.services);

  workers.push(w);

  return w;
};

const deviceMessage = (recipients: Array<{ deviceId: string; connectionId: string }>, events: any[] = [ { event: 'update', some: 'thing' } ]) => ({
  payload: { event: 'device_message', recipients, events },
});

describe('NexxusBaseTransportWorker.init', () => {
  it('runs beforeConsume once every service is connected and before consuming, then initTransport', async () => {
    const w = worker();

    await w.init();

    // A volatile transport picks its slot in beforeConsume: it asks the broker
    // which slot queues exist, then renames the queue about to be consumed.
    expect(w.atBeforeConsume).toEqual({ available: true, consuming: false });
    expect(w.order).toEqual(['beforeConsume', 'initTransport']);
    expect(w.any().initialized).toBe(true);
  });

  it('warns and short-circuits when already initialized', async () => {
    const w = worker();

    await w.init();
    w.order.length = 0;
    logger.entries = [];

    await w.init();

    expect(w.order).toEqual([]); // no second beforeConsume/initTransport
    expect(logger.has('warning', /FakeTransport already initialized/)).toBe(true);
  });
});

describe('NexxusBaseTransportWorker.processMessage', () => {
  it('fans a device_message out to every recipient connection', async () => {
    const w = worker();

    await w.any().processMessage(deviceMessage([
      { deviceId: 'd1', connectionId: 'c1' },
      { deviceId: 'd1', connectionId: 'c2' },
      { deviceId: 'd2', connectionId: 'c3' },
    ]));

    expect(w.sent.map(s => [ s.deviceId, s.connectionId ])).toEqual([ [ 'd1', 'c1' ], [ 'd1', 'c2' ], [ 'd2', 'c3' ] ]);
    expect(w.sent[0].data).toEqual({ event: 'update', some: 'thing' });
  });

  it('sends each recipient every event of the message, in order', async () => {
    const w = worker();

    await w.any().processMessage(deviceMessage(
      [ { deviceId: 'd1', connectionId: 'c1' }, { deviceId: 'd2', connectionId: 'c2' } ],
      [ { event: 'one' }, { event: 'two' } ]
    ));

    expect(w.sent.map(s => [ s.connectionId, s.data.event ])).toEqual([ [ 'c1', 'one' ], [ 'c1', 'two' ], [ 'c2', 'one' ], [ 'c2', 'two' ] ]);
  });

  it('warns on device_logout — only a volatile transport has connections to drop', async () => {
    const w = worker();

    await w.any().processMessage({ payload: { event: 'device_logout', deviceIds: [ 'd1' ] } });

    expect(w.sent).toHaveLength(0);
    expect(logger.has('warning', /device_logout for 1 device\(s\), but this transport holds no connections/)).toBe(true);
  });

  it('warns on connection_evicted — only a volatile transport has connections to close', async () => {
    const w = worker();

    await w.any().processMessage({ payload: { event: 'connection_evicted', connections: [ { deviceId: 'd1', connectionId: 'c1' } ] } });

    expect(w.sent).toHaveLength(0);
    expect(logger.has('warning', /connection_evicted for 1 connection\(s\), but this transport holds no connections/)).toBe(true);
  });

  it('fails an unknown event type with a terminal error, so it is dead-lettered', async () => {
    const w = worker();
    const err = await w.any().processMessage({ payload: { event: 'something_else' } })
      .catch((e: unknown) => e) as NexxusWorkerUnsupportedEventException;

    expect(err).toBeInstanceOf(NexxusWorkerUnsupportedEventException);
    expect(err.terminal).toBe(true);
    expect(err.message).toBe('Transports don\'t handle "something_else" events');
    expect(w.sent).toHaveLength(0);
  });

  it('warns and drops a device_message with no recipients', async () => {
    const w = worker();

    await w.any().processMessage(deviceMessage([]));

    expect(w.sent).toHaveLength(0);
    expect(logger.has('warning', /No recipients provided/)).toBe(true);
  });
});

describe('NexxusBaseTransportWorker request outcomes', () => {
  /** A request sent by connection `c1` of device `d1`. */
  const ORIGIN = 'req-1|d1|c1';
  const EVENT = { event: 'model_created', model: { id: 'r1' }, metadata: { channels: [ 'ch' ] } };
  const OTHER = { event: 'model_created', model: { id: 'r2' }, metadata: { channels: [ 'ch' ] } };
  const COMPLETED = { event: 'request_completed', requestId: 'req-1' };
  const named = (event: typeof EVENT) => ({ ...event, metadata: { ...event.metadata, requestId: 'req-1' } });

  const fromSender = (
    recipients: Array<{ deviceId: string; connectionId: string }>,
    origin = ORIGIN,
    extra: Record<string, unknown> = {},
    events = [ EVENT ]
  ) => ({
    payload: { event: 'device_message', recipients, events, origin, ...extra },
  });

  it('names the request on the events for the connection that sent it, then tells it the request succeeded', async () => {
    const w = worker();

    await w.any().processMessage(fromSender(
      [ { deviceId: 'd1', connectionId: 'c1' }, { deviceId: 'd2', connectionId: 'c2' } ],
      ORIGIN,
      {},
      [ EVENT, OTHER ]
    ));

    expect(w.sent).toEqual([
      { deviceId: 'd1', connectionId: 'c1', data: named(EVENT) },
      { deviceId: 'd1', connectionId: 'c1', data: named(OTHER) },
      { deviceId: 'd1', connectionId: 'c1', data: COMPLETED },
      { deviceId: 'd2', connectionId: 'c2', data: EVENT },
      { deviceId: 'd2', connectionId: 'c2', data: OTHER },
    ]);
  });

  it('names the items that went through, when the message names them', async () => {
    const w = worker();

    await w.any().processMessage(fromSender([ { deviceId: 'd1', connectionId: 'c1' } ], ORIGIN, { items: [ 0, 2 ] }));

    expect(w.sent.at(-1)).toEqual({ deviceId: 'd1', connectionId: 'c1', data: { ...COMPLETED, items: [ 0, 2 ] } });
  });

  it('only tells the connection that sent the request it succeeded when it is no recipient', async () => {
    const w = worker();

    await w.any().processMessage(fromSender([], ORIGIN, {}, []));

    expect(w.sent).toEqual([ { deviceId: 'd1', connectionId: 'c1', data: COMPLETED } ]);
    expect(logger.has('warning', /No recipients provided/)).toBe(false);
  });

  it('names no request when the origin has no connection', async () => {
    const w = worker();

    await w.any().processMessage(fromSender([ { deviceId: 'd1', connectionId: 'c1' } ], 'req-1|d1|'));

    expect(w.sent).toEqual([ { deviceId: 'd1', connectionId: 'c1', data: EVENT } ]);
  });

  it('tells the connection that sent a request that all of it failed', async () => {
    const w = worker();

    await w.any().processMessage({
      payload: { event: 'request_failed', origin: ORIGIN, reason: 'not_found', message: 'Model instance with ID "r1" not found' },
    });

    expect(w.sent).toEqual([ {
      deviceId: 'd1',
      connectionId: 'c1',
      data: { event: 'request_failed', requestId: 'req-1', reason: 'not_found', message: 'Model instance with ID "r1" not found' },
    } ]);
  });

  it('tells the connection that sent a request which items of it failed, and why', async () => {
    const items = [
      { index: 1, reason: 'not_found', message: 'Model instance with ID "r2" not found' },
      { index: 3, reason: 'invalid', message: 'mapper_parsing_exception: failed to parse field [count]' },
    ];
    const w = worker();

    await w.any().processMessage({ payload: { event: 'request_failed', origin: ORIGIN, items } });

    expect(w.sent).toEqual([ { deviceId: 'd1', connectionId: 'c1', data: { event: 'request_failed', requestId: 'req-1', items } } ]);
  });

  it('warns and drops a request_failed with no connection to tell', async () => {
    const w = worker();

    await w.any().processMessage({ payload: { event: 'request_failed', origin: 'req-1||', reason: 'error', message: 'x' } });

    expect(w.sent).toHaveLength(0);
    expect(logger.has('warning', /request_failed with no connection to tell, from origin "req-1\|\|"/)).toBe(true);
  });
});
