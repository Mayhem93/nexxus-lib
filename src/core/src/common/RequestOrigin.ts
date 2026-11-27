import type { NexxusTransportRecipient } from './QueuePayloads';

/**
 * Which write request a pipeline message comes from, and the connection that
 * sent it: the `origin` that messages carry through the pipeline, as the string
 * `requestId|deviceId|connectionId`.
 *
 * The API mints the request id for every create, update and delete. The device
 * and the connection are those of the client that sent the request, and are
 * empty when it came without them. Only a connection is told how its request
 * ended.
 */
export class NexxusRequestOrigin {
  private static readonly SEPARATOR = '|';

  public readonly requestId: string;
  public readonly deviceId: string | null;
  public readonly connectionId: string | null;

  /** An empty device or connection id counts as none. */
  constructor(requestId: string, deviceId: string | null = null, connectionId: string | null = null) {
    this.requestId = requestId;
    this.deviceId = deviceId || null;
    this.connectionId = connectionId || null;
  }

  /**
   * Read an origin string. Returns null when there's none, or when it isn't
   * one: not three parts, or no request id.
   */
  public static parse(origin: string | undefined): NexxusRequestOrigin | null {
    if (origin === undefined) {
      return null;
    }

    const [ requestId, deviceId, connectionId, ...rest ] = origin.split(NexxusRequestOrigin.SEPARATOR);

    if (!requestId || deviceId === undefined || connectionId === undefined || rest.length > 0) {
      return null;
    }

    return new NexxusRequestOrigin(requestId, deviceId, connectionId);
  }

  /** The connection to tell how the request ended. Null when it came without one. */
  public get connection(): NexxusTransportRecipient | null {
    if (this.deviceId === null || this.connectionId === null) {
      return null;
    }

    return { deviceId: this.deviceId, connectionId: this.connectionId };
  }

  /** The origin string, as messages carry it. */
  public toString(): string {
    return [ this.requestId, this.deviceId ?? '', this.connectionId ?? '' ].join(NexxusRequestOrigin.SEPARATOR);
  }
}
