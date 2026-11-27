import {
  NexxusBaseQueuePayload,
  NexxusRequestFailedPayload,
  NexxusRequestFailure,
  NexxusRequestOrigin,
  NexxusTransportConnectionPayload,
  NexxusTransportRecipient,
  NexxusTransportRequestCompletedPayload,
  NexxusTransportWorkerPayload
} from '@mayhem93/nexxus-core-lib';
import { NexxusQueueMessage } from '@mayhem93/nexxus-message-queue-lib';

import {
  NexxusBaseWorker,
  NexxusBaseWorkerEvents,
  NexxusBaseWorkerConfig,
  NexxusBaseWorkerStats,
  NexxusWorkerServices
} from '../BaseWorker';
import { NexxusWorkerUnsupportedEventException } from '../Exceptions';

export type NexxusBaseTransportWorkerConfig = NexxusBaseWorkerConfig & {}

export type NexxusBaseTransportWorkerStats = NexxusBaseWorkerStats & {}

export abstract class NexxusBaseTransportWorker<
  T extends NexxusBaseTransportWorkerConfig,
  Ev extends NexxusBaseWorkerEvents = {},
  S extends NexxusBaseTransportWorkerStats = NexxusBaseTransportWorkerStats
> extends NexxusBaseWorker<T, Ev, NexxusTransportWorkerPayload, S> {

  protected static loggerLabel: Readonly<string> = "NxxTransport";

  protected initialized: boolean = false;

  constructor(services: NexxusWorkerServices) {
    super(services);
  }

  public async init(): Promise<void> {
    const label = (this.constructor as typeof NexxusBaseTransportWorker).loggerLabel;

    if (this.initialized) {
      NexxusBaseTransportWorker.logger.warn(
        `${this.constructor.name} already initialized`,
        label
      );

      return;
    }

    await super.init();
    await this.initTransport();

    this.initialized = true;
  }

  /**
   * Subclass binds its transport-specific listener or service connection.
   * Called once during init, after the message queue consumer is wired.
   */
  protected abstract initTransport(): Promise<void>;

  /**
   * Subclass delivers `data` to one connection of a device via its specific
   * transport mechanism. Called by processMessage with each event of an
   * incoming device_message, for each recipient, and with `request_completed`
   * or `request_failed` for the connection that sent a write request. Subclass
   * owns the "no live handle / no valid token" decision (typically log a warn).
   *
   * `data` is a union discriminated on `data.event`; subclass switches on it and
   * TS narrows each case to the matching variant.
   */
  protected abstract sendToConnection(
    deviceId: string,
    connectionId: string,
    data: NexxusTransportConnectionPayload
  ): Promise<void>;

  /**
   * End the live connections of devices whose sessions were ended by logout.
   *
   * Only a volatile transport holds a connection to end, and the API sends
   * `device_logout` to volatile transports only — so reaching this default means
   * a message went somewhere it has no meaning.
   */
  protected async handleDeviceLogout(deviceIds: Array<string>): Promise<void> {
    NexxusBaseTransportWorker.logger.warn(
      `Received device_logout for ${deviceIds.length} device(s), but this transport holds no connections`,
      (this.constructor as typeof NexxusBaseTransportWorker).loggerLabel
    );
  }

  /**
   * Close connections evicted to keep their devices within their cap. Only a
   * volatile transport holds a connection to close, and only volatile
   * connections are evicted, so reaching this default means a message went
   * somewhere it has no meaning.
   */
  protected handleConnectionEvicted(connections: Array<NexxusTransportRecipient>): Promise<void> {
    NexxusBaseTransportWorker.logger.warn(
      `Received connection_evicted for ${connections.length} connection(s), but this transport holds no connections`,
      (this.constructor as typeof NexxusBaseTransportWorker).loggerLabel
    );

    return Promise.resolve();
  }

  protected async processMessage(msg: NexxusQueueMessage<NexxusTransportWorkerPayload>): Promise<void> {
    const payload = msg.payload;
    const label = (this.constructor as typeof NexxusBaseTransportWorker).loggerLabel;

    if (payload.event === 'device_logout') {
      await this.handleDeviceLogout(payload.deviceIds);

      return;
    }

    if (payload.event === 'connection_evicted') {
      await this.handleConnectionEvicted(payload.connections);

      return;
    }

    if (payload.event === 'request_failed') {
      await this.handleRequestFailed(payload);

      return;
    }

    if (payload.event !== 'device_message') {
      throw new NexxusWorkerUnsupportedEventException(
        `Transports don't handle "${(payload as NexxusBaseQueuePayload).event}" events`
      );
    }

    const origin = NexxusRequestOrigin.parse(payload.origin);
    const sender = origin?.connection;

    if (payload.recipients.length === 0 && !sender) {
      NexxusBaseTransportWorker.logger.warn(
        'No recipients provided in device_message payload',
        label
      );

      return;
    }

    // Word that the request succeeded, for the connection that sent it.
    const completed: NexxusTransportRequestCompletedPayload | null = origin && sender
      ? { event: 'request_completed', requestId: origin.requestId, ...(payload.items ? { items: payload.items } : {}) }
      : null;
    let senderTold = false;

    for (const { deviceId, connectionId } of payload.recipients) {
      if (!completed || deviceId !== sender!.deviceId || connectionId !== sender!.connectionId) {
        for (const event of payload.events) {
          await this.sendToConnection(deviceId, connectionId, event);
        }

        continue;
      }

      // The connection that sent the request: the events name the request, and
      // are followed by word that it succeeded.
      for (const event of payload.events) {
        await this.sendToConnection(deviceId, connectionId, { ...event, metadata: { ...event.metadata, requestId: completed.requestId } });
      }

      await this.sendToConnection(deviceId, connectionId, completed);

      senderTold = true;
    }

    if (completed && !senderTold) {
      await this.sendToConnection(sender!.deviceId, sender!.connectionId, completed);
    }
  }

  /**
   * Tell the connection that sent a write request how it failed: all of it,
   * with `reason` and `message`, or item by item. Nothing is sent for a
   * request that came without a connection.
   */
  private async handleRequestFailed(payload: NexxusRequestFailedPayload): Promise<void> {
    const origin = NexxusRequestOrigin.parse(payload.origin);
    const sender = origin?.connection;

    if (!origin || !sender) {
      NexxusBaseTransportWorker.logger.warn(
        `Received request_failed with no connection to tell, from origin "${payload.origin}"`,
        (this.constructor as typeof NexxusBaseTransportWorker).loggerLabel
      );

      return;
    }

    const failure: NexxusRequestFailure = payload.items
      ? { items: payload.items }
      : { reason: payload.reason, message: payload.message };

    await this.sendToConnection(sender.deviceId, sender.connectionId, {
      event: 'request_failed',
      requestId: origin.requestId,
      ...failure
    });
  }
}
