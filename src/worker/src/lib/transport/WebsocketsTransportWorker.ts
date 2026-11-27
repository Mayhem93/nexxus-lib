import {
  ConfigCliArgs,
  ConfigEnvVars,
  NexxusQueueName,
  NexxusTransportConnectionPayload,
  InvalidTokenException,
  TokenExpiredException,
  SessionEndedException
} from '@mayhem93/nexxus-core-lib';
import { RedisDeviceInvalidParamsException, RedisKeyNotFoundException } from '@mayhem93/nexxus-redis';

import {
  NexxusVolatileTransportWorker,
  NexxusVolatileTransportWorkerConfig,
  NexxusVolatileTransportWorkerStats,
  type NexxusDeviceDisconnectReason
} from './VolatileTransportWorker';
import { NexxusBaseWorkerEvents, NexxusBaseWorkerStats, NexxusWorkerServices } from '../BaseWorker';
import { NexxusWorkerUnsupportedEventException } from '../Exceptions';
import { NexxusWsClient } from './ws/Client';
import {
  NexxusWsInternalServerException,
  NexxusWsInvalidParametersException,
  NexxusWsDeviceNotFoundException,
  NexxusWsTokenExpiredException,
  NexxusWsSessionEndedException
} from './ws/Exceptions';

import { WebSocketServer, type WebSocket } from 'ws';

import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as https from 'node:https';
import { readFileSync } from 'node:fs';
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';

export type NexxusWebsocketsTransportWorkerConfig = NexxusVolatileTransportWorkerConfig & {
  name: string;
  port: number;
  /** PEM key and certificate. When set, the transport accepts TLS connections only (`wss://`). */
  ssl?: {
    sslKeyPath: string;
    sslCertPath: string;
  };
  /** Seconds between pings to each connection. */
  heartbeatInterval?: number;
  /** Largest message, in bytes after decompression, a client may send. */
  maxMessageSize?: number;
  /** Seconds a connection gets to register before it is closed. */
  registerTimeout?: number;
  /** Class name of the logger service (see `NexxusApiConfig.logger`). */
  logger: string;
  /** Class name of the database adapter (see `NexxusApiConfig.database`). */
  database: string;
  /** Class name of the message-queue adapter (see `NexxusApiConfig.message_queue`). */
  message_queue: string;
}

type NexxusWebsocketsTransportWorkerEvents = NexxusBaseWorkerEvents & {
  message: [string];
}

type NexxusWebsocketsTransportWorkerStats = NexxusVolatileTransportWorkerStats & {
  unregisteredClients: number;
  registeredClients: number;
  totalConnections: number;
}

export class NexxusWebsocketsTransportWorker extends NexxusVolatileTransportWorker<
  NexxusWebsocketsTransportWorkerConfig,
  NexxusWebsocketsTransportWorkerEvents,
  NexxusWebsocketsTransportWorkerStats
> {
  protected nodeRole: string = 'websockets-transport';
  protected queueName : NexxusQueueName = 'websockets-transport';
  protected static loggerLabel: Readonly<string> = 'NxxWebsocketsTransportWorker';
  protected static cliArgs: ConfigCliArgs = [];
  protected static envVars: ConfigEnvVars = [];
  protected static schemaPath: string = path.join(__dirname, '../../../src/schemas/websockets-transport-worker.schema.json');

  /**
   * WebSocket close codes for each reason a device is disconnected. The client
   * branches on the code: `logged_out` means don't reconnect; `token_expired`
   * means refresh, then reconnect; `service_restart` means reconnect after a
   * short random delay, so a node's clients don't all come back at once;
   * `evicted` means don't reconnect on its own, since the device opened more
   * connections than its application allows. All but `service_restart` are in
   * the 4000–4999 range reserved for applications; `service_restart` is the
   * standard 1012. The reason string travels alongside for traceability.
   */
  private static readonly CLOSE_CODES: Readonly<Record<NexxusDeviceDisconnectReason, number>> = {
    logged_out: 4001,
    token_expired: 4002,
    evicted: 4003,
    service_restart: 1012
  };

  /**
   * Code and reason a new connection is closed with while the slot queue is
   * lost: the standard 1013, try again later. The client backs off before
   * reconnecting.
   */
  private static readonly TRY_AGAIN_LATER = { code: 1013, reason: 'try_again_later' } as const;

  /**
   * Code and reason a connection is closed with when it hasn't registered
   * within `registerTimeout` seconds. The client reconnects once it has a
   * token to register with.
   */
  private static readonly REGISTER_TIMEOUT = { code: 4004, reason: 'register_timeout' } as const;

  /** Seconds between pings when `heartbeatInterval` isn't configured. */
  private static readonly DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 30;

  /** Bytes when `maxMessageSize` isn't configured. */
  private static readonly DEFAULT_MAX_MESSAGE_SIZE = 16_384;

  /** Seconds when `registerTimeout` isn't configured. */
  private static readonly DEFAULT_REGISTER_TIMEOUT_SECONDS = 30;

  /**
   * How long connections get to close cleanly when they are all ended at once,
   * before the ones still open are cut off. Leaves the rest of shutdown room
   * within a process manager's stop timeout, such as supervisord's default of
   * 10 seconds.
   */
  private static readonly DISCONNECT_ALL_GRACE_MS = 3_000;

  private server! : WebSocketServer;
  /** The HTTPS server the WebSocket server runs on, when `ssl` is set. */
  private httpsServer: https.Server | null = null;
  /**
   * Settles once the server has stopped and its last connection has ended,
   * with the error closing it raised, if any. Set by `stopAcceptingConnections`.
   */
  private serverClosed: Promise<Error | undefined> | null = null;
  /**
   * `disconnectAllDevices` calls waiting for the connections they ended to be
   * torn down, each with the ones still to go. Settled in `handleDisconnect`.
   */
  private teardownWaiters: Array<{ pending: Set<NexxusWsClient>; resolve: () => void }> = [];
  private unregisteredClients: Set<NexxusWsClient> = new Set();
  /** Registered connections, by connection id. A connection's id is its client's `id`. */
  private registeredClients: Map<string, NexxusWsClient> = new Map();
  /**
   * Connections registering, by connection id: held from before their entry is
   * written to Redis until they are in `registeredClients`, or have failed.
   */
  private openingConnections: Map<string, NexxusWsClient> = new Map();
  private wsToNexxusClientMap: Map<WebSocket, NexxusWsClient> = new Map();

  constructor(services: NexxusWorkerServices) {
    super(services);
  }

  protected async initTransport(): Promise<void> {
    const ssl = this.config.ssl;

    // Without TLS, `ws` creates its HTTP server itself, from `port`. With TLS, it
    // runs on an HTTPS server of ours, which this method starts listening.
    this.httpsServer = ssl
      ? https.createServer(
        { key: readFileSync(ssl.sslKeyPath), cert: readFileSync(ssl.sslCertPath) },
        NexxusWebsocketsTransportWorker.answerUpgradeRequired
      )
      : null;

    this.server = new WebSocketServer({
      ...(this.httpsServer ? { server: this.httpsServer } : { port: this.config.port }),
      autoPong: true,
      // Checked after decompression. A larger message closes its connection with 1009.
      maxPayload: this.config.maxMessageSize ?? NexxusWebsocketsTransportWorker.DEFAULT_MAX_MESSAGE_SIZE,
      perMessageDeflate: {
        zlibDeflateOptions: {
          chunkSize: 1024,
          memLevel: 7,
          level: 1
        },
        zlibInflateOptions: {
          chunkSize: 10 * 1024
        },
        clientNoContextTakeover: true,
        serverNoContextTakeover: true,
        serverMaxWindowBits: 10,
        concurrencyLimit: 10,
        threshold: 2048
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onBindError = (err: Error) => reject(err);

      this.server.once('listening', () => {
        this.server.removeListener('error', onBindError);

        NexxusWebsocketsTransportWorker.logger.info(
          `WebSocket server listening on port ${this.config.port}${ssl ? ' (TLS)' : ''}`,
          NexxusWebsocketsTransportWorker.loggerLabel
        );
        resolve();
      });

      this.server.once('error', onBindError);

      // `ws` passes the HTTPS server's 'listening' and 'error' on as its own.
      this.httpsServer?.listen(this.config.port);
    });

    // The bind-time listener above is gone once we're listening. Without a
    // lasting one, a later server-level error would be an unhandled 'error'
    // event, which is fatal to the process.
    this.server.on('error', (err: Error) => {
      NexxusWebsocketsTransportWorker.logger.error(
        `WebSocket server error: ${err.message}`,
        { error: err },
        NexxusWebsocketsTransportWorker.loggerLabel
      );
    });

    this.server.on('connection', this.handleConnection.bind(this));
  }

  protected sendToConnection(
    deviceId: string,
    connectionId: string,
    data: NexxusTransportConnectionPayload
  ): Promise<void> {
    const client = this.registeredClients.get(connectionId);

    if (!client) {
      // Routed to this node's queue, but not held here: it closed while this
      // message was on its way, or it is dead and still routed.
      NexxusWebsocketsTransportWorker.logger.info(
        `No registered connection "${connectionId}" for device ID: "${deviceId}"`,
        { deviceId, connectionId },
        NexxusWebsocketsTransportWorker.loggerLabel
      );

      this.tearDownDeadConnection(deviceId, connectionId);

      return Promise.resolve();
    }

    // Checked here, when there is something to deliver, rather than on a timer:
    // a well-behaved client refreshes its access token in place before expiry,
    // so this only ever catches one that didn't. It gets nothing past its
    // token's lifetime, and is disconnected with the reason. Only this
    // connection: each one rests on its own token.
    if (client.isTokenExpired()) {
      this.disconnectClient(client, deviceId, 'token_expired');

      return Promise.resolve();
    }

    switch (data.event) {
      case 'model_created':
      case 'model_updated':
      case 'model_deleted':
      case 'request_completed':
      case 'request_failed':
        client.sendMessage(data.event, data);

        return Promise.resolve();

      default:
        // Unreachable by type, reachable at runtime: a newer Transport Manager
        // can send an event this transport predates. It's the same event for
        // every recipient in the message, so the first one stops the whole one.
        return Promise.reject(new NexxusWorkerUnsupportedEventException(
          `The websockets transport doesn't deliver "${(data as { event: string }).event}" events`
        ));
    }
  }

  protected disconnectDevice(deviceId: string, reason: NexxusDeviceDisconnectReason): Promise<void> {
    const clients = [ ...this.registeredClients.values() ].filter(client => client.getDeviceId() === deviceId);

    if (clients.length === 0) {
      // Already gone — the client may have closed it at the same moment.
      NexxusWebsocketsTransportWorker.logger.debug(
        `No live connection to end for device ID: "${deviceId}" (${reason})`,
        { deviceId, reason },
        NexxusWebsocketsTransportWorker.loggerLabel
      );

      return Promise.resolve();
    }

    for (const client of clients) {
      this.disconnectClient(client, deviceId, reason);
    }

    return Promise.resolve();
  }

  protected disconnectConnection(deviceId: string, connectionId: string, reason: NexxusDeviceDisconnectReason): Promise<void> {
    const client = this.registeredClients.get(connectionId) ?? this.openingConnections.get(connectionId);

    if (!client) {
      // Already gone — the client may have closed it at the same moment.
      NexxusWebsocketsTransportWorker.logger.debug(
        `No connection "${connectionId}" of device ID: "${deviceId}" to end (${reason})`,
        { deviceId, connectionId, reason },
        NexxusWebsocketsTransportWorker.loggerLabel
      );

      return Promise.resolve();
    }

    this.disconnectClient(client, deviceId, reason);

    return Promise.resolve();
  }

  /**
   * Close one connection of `deviceId`, telling the client why. Only closes the
   * socket: teardown happens in `handleDisconnect`, the same path as a
   * client-initiated close, so it runs exactly once whoever closes first.
   */
  private disconnectClient(client: NexxusWsClient, deviceId: string, reason: NexxusDeviceDisconnectReason): void {
    NexxusWebsocketsTransportWorker.logger.info(
      `Disconnecting connection "${client.id}" of device ID: "${deviceId}" (${reason})`,
      { deviceId, connectionId: client.id, reason },
      NexxusWebsocketsTransportWorker.loggerLabel
    );

    client.close(NexxusWebsocketsTransportWorker.CLOSE_CODES[reason], reason);
  }

  protected holdsConnection(connectionId: string): boolean {
    return this.registeredClients.has(connectionId) || this.openingConnections.has(connectionId);
  }

  protected stopAcceptingConnections(): void {
    // Never listened: `init()` stopped before the transport started.
    if (!this.server) {
      return;
    }

    const httpsServer = this.httpsServer;

    // Each resolves with its error rather than rejecting: `close()` only awaits
    // them at the very end, and a rejection left waiting that long counts as
    // unhandled.
    this.serverClosed = Promise.all([
      new Promise<Error | undefined>(resolve => {
        this.server.close(err => resolve(err));
      }),
      // `ws` closes only an HTTP server it created itself: the HTTPS one is ours.
      httpsServer
        ? new Promise<Error | undefined>(resolve => {
          httpsServer.close(err => resolve(err));
        })
        : undefined
    ]).then(([ wsError, httpsError ]) => wsError ?? httpsError);
  }

  protected async disconnectAllDevices(reason: NexxusDeviceDisconnectReason): Promise<void> {
    const clients = [ ...this.wsToNexxusClientMap.values() ];

    if (clients.length === 0) {
      return;
    }

    NexxusWebsocketsTransportWorker.logger.info(
      `Ending all ${clients.length} connection(s) (${reason})`,
      { reason, connections: clients.length },
      NexxusWebsocketsTransportWorker.loggerLabel
    );

    // Only these: a connection that arrives meanwhile isn't this call's to
    // wait for.
    const tornDown = this.waitUntilTornDown(clients);

    // Registered or not: a connection that hasn't registered yet is one more
    // client to tell.
    for (const client of clients) {
      client.close(NexxusWebsocketsTransportWorker.CLOSE_CODES[reason], reason);
    }

    // A client that hasn't closed its end by then is cut off. Its connection is
    // torn down all the same.
    const cutOff = setTimeout(() => {
      const open = clients.filter(client => !client.isClosed());

      if (open.length === 0) {
        return;
      }

      NexxusWebsocketsTransportWorker.logger.info(
        `Cutting off ${open.length} connection(s) still open after ${NexxusWebsocketsTransportWorker.DISCONNECT_ALL_GRACE_MS} ms`,
        { reason, connections: open.length },
        NexxusWebsocketsTransportWorker.loggerLabel
      );

      for (const client of open) {
        client.terminate();
      }
    }, NexxusWebsocketsTransportWorker.DISCONNECT_ALL_GRACE_MS);

    await tornDown;

    clearTimeout(cutOff);
  }

  /** Resolves once each of `clients`, all of them connected now, has been torn down. */
  private waitUntilTornDown(clients: NexxusWsClient[]): Promise<void> {
    return new Promise<void>(resolve => {
      this.teardownWaiters.push({ pending: new Set(clients), resolve });
    });
  }

  private handleConnection(ws: WebSocket): void {
    // Nothing would reach this connection while the slot queue is lost.
    if (this.isSlotQueueLost) {
      // A ws socket with no 'error' listener throws on one.
      ws.on('error', (err: Error) => {
        NexxusWebsocketsTransportWorker.logger.debug(
          `WebSocket error on a connection turned away: ${err.message}`,
          NexxusWebsocketsTransportWorker.loggerLabel
        );
      });

      ws.close(NexxusWebsocketsTransportWorker.TRY_AGAIN_LATER.code, NexxusWebsocketsTransportWorker.TRY_AGAIN_LATER.reason);

      NexxusWebsocketsTransportWorker.logger.debug(
        'Turned a connection away: the slot queue is lost',
        NexxusWebsocketsTransportWorker.loggerLabel
      );

      return;
    }

    const clientId = crypto.randomUUID();
    const heartbeatInterval = this.config.heartbeatInterval ?? NexxusWebsocketsTransportWorker.DEFAULT_HEARTBEAT_INTERVAL_SECONDS;
    const client = new NexxusWsClient(clientId, ws, heartbeatInterval * 1000);

    NexxusWebsocketsTransportWorker.logger.info(`New client connected with ID: "${clientId}"`,
      { clientId },
      NexxusWebsocketsTransportWorker.loggerLabel
    );

    this.wsToNexxusClientMap.set(ws, client);
    this.unregisteredClients.add(client);

    // A connection that never registers holds a socket for nothing. One still
    // registering when time is up is closed too; its teardown waits for the
    // registration, as for any close.
    const registerTimeout = this.config.registerTimeout ?? NexxusWebsocketsTransportWorker.DEFAULT_REGISTER_TIMEOUT_SECONDS;
    const registerTimer = setTimeout(() => {
      if (client.isRegistered()) {
        return;
      }

      NexxusWebsocketsTransportWorker.logger.info(
        `Client "${clientId}" didn't register within ${registerTimeout} s; closing it`,
        { clientId },
        NexxusWebsocketsTransportWorker.loggerLabel
      );

      client.close(NexxusWebsocketsTransportWorker.REGISTER_TIMEOUT.code, NexxusWebsocketsTransportWorker.REGISTER_TIMEOUT.reason);
    }, registerTimeout * 1000);

    // The registration in flight on this connection, if any. The connection's
    // teardown waits for it: one that closed mid-registration would otherwise
    // find nothing to tear down, and the registration would then open the
    // connection in Redis, with no socket behind it.
    let registration: Promise<void> = Promise.resolve();

    // `on`, not `once`: the client is only considered registered once
    // `handleRegister` has opened the connection in Redis, so a failed attempt has
    // to be retryable. The client's own in-flight guard is what stops a burst of
    // register frames.
    client.on('register', (token, lostConnectionId) => {
      registration = this.handleRegister(client, token, lostConnectionId);
    });

    // A registered connection moving onto a fresh access token without dropping:
    // the client got it from `/auth/refresh` and sends it here before the current
    // one expires. Verification is CPU-only; nothing here touches Redis.
    client.on('refresh_access_token', token => {
      // Non-null: the client only emits this once registered.
      const deviceId = client.getDeviceId()!;

      try {
        const expiresAt = this.authenticateRefreshedToken(token, deviceId, client.getAppId()!);

        client.confirmTokenRefresh(expiresAt);
        client.sendMessage('refresh_access_token', { success: true });
      } catch (e : Error | unknown) {
        // The connection keeps the token it had: a rejected refresh doesn't cut
        // it short, and the expiry check still ends it on time if no valid one
        // arrives.
        // No SESSION_ENDED here: a refresh never reads the session (no Redis),
        // and a logged-out device has its socket closed with 4001 instead.
        if (e instanceof TokenExpiredException) {
          client.sendError(new NexxusWsTokenExpiredException('Token has expired — refresh it and send it again.'));
        } else if (e instanceof InvalidTokenException) {
          client.sendError(new NexxusWsInvalidParametersException(`Invalid token: ${e.message}`));
        } else {
          client.sendError(new NexxusWsInternalServerException('An unexpected error occurred while refreshing the access token.'));

          NexxusWebsocketsTransportWorker.logger.error(
            `Unexpected error refreshing the access token of device ID "${deviceId}"`,
            { error: e, deviceId },
            NexxusWebsocketsTransportWorker.loggerLabel
          );
        }
      }
    });

    // A ws socket with no 'error' listener throws, which any client could
    // trigger with a malformed frame or an abrupt reset. 'close' follows an
    // error, so cleanup is left to handleDisconnect.
    ws.on('error', (err: Error) => {
      NexxusWebsocketsTransportWorker.logger.error(
        `WebSocket error for client "${clientId}": ${err.message}`,
        { clientId, error: err },
        NexxusWebsocketsTransportWorker.loggerLabel
      );
    });

    ws.on('close', (code: number, reason: Buffer) => {
      clearTimeout(registerTimer);

      void registration.then(() => this.handleDisconnect(ws, code, reason));
    });
  }

  /**
   * Verify the token a connection registers with, and open the connection, for
   * the device the token names, in Redis. Never rejects, which the connection's
   * teardown relies on: a failure is answered on the connection, which stays
   * unregistered and free to try again.
   *
   * Before it opens, the connection the client says it lost, if any, is torn
   * down, and so are the device's dead connections on this node's queue. Once
   * it has, the device's oldest connections are evicted if it is over its cap.
   */
  private async handleRegister(client: NexxusWsClient, token: string, lostConnectionId?: string): Promise<void> {
    let deviceId: string | undefined;

    try {
      // The device is a claim inside the token, not a value the client chose,
      // so a client can only ever register the device its own token names.
      const registration = await this.authenticateDevice(token);

      deviceId = registration.deviceId;

      if (lostConnectionId) {
        await this.releaseLostConnection(deviceId, lostConnectionId);
      }

      this.tearDownDeadConnections(deviceId, registration.connections);

      // Held from here on, before its entry is written (see `holdsConnection`).
      this.openingConnections.set(client.id, client);

      try {
        await this.registerConnection(deviceId, client.id);

        this.unregisteredClients.delete(client);
        this.registeredClients.set(client.id, client);
      } finally {
        this.openingConnections.delete(client.id);
      }

      client.confirmRegistration(deviceId, registration.appId, registration.expiresAt);
      client.sendMessage('register', { success: true, connectionId: client.id });

      NexxusWebsocketsTransportWorker.logger.info(`Client "${client.id}" registered with device ID: "${deviceId}"`,
        { deviceId, clientId: client.id },
        NexxusWebsocketsTransportWorker.loggerLabel
      );

      this.evictConnectionsOverCap(registration, client.id, lostConnectionId);
    } catch (e : Error | unknown) {
      // Leaves the client unregistered and free to try again.
      client.failRegistration();

      // TOKEN_EXPIRED and SESSION_ENDED get their own codes because they call
      // for different responses — refresh, versus start a new session — and
      // the client shouldn't have to parse a message to tell them apart.
      if (e instanceof TokenExpiredException) {
        // No reconnect needed: this socket stays open and `register` can be
        // sent again on it once the client holds a fresh token.
        client.sendError(new NexxusWsTokenExpiredException('Token has expired — refresh it and register again.'));
      } else if (e instanceof SessionEndedException) {
        client.sendError(new NexxusWsSessionEndedException(e.message));
      } else if (e instanceof InvalidTokenException) {
        client.sendError(new NexxusWsInvalidParametersException(`Invalid token: ${(e as Error).message}`));
      } else if (e instanceof RedisKeyNotFoundException) {
        // Structurally valid token for a device whose record is gone.
        client.sendError(new NexxusWsDeviceNotFoundException('The device this token was issued to no longer exists.'));
      } else if (e instanceof RedisDeviceInvalidParamsException) {
        client.sendError(new NexxusWsInvalidParametersException(`Invalid parameters for device with ID "${deviceId}": ${e.message}`));
      } else {
        client.sendError(new NexxusWsInternalServerException('An unexpected error occurred while registering the device.'));

        NexxusWebsocketsTransportWorker.logger.error(`Unexpected error during client registration for device ID "${deviceId}"`, { error: e, deviceId }, NexxusWebsocketsTransportWorker.loggerLabel);
      }
    }
  }

  private async handleDisconnect(ws: WebSocket, code: number, reason: Buffer): Promise<void> {
    NexxusWebsocketsTransportWorker.logger.debug('Handling client disconnect...', NexxusWebsocketsTransportWorker.loggerLabel);

    const nxxWsClient = this.wsToNexxusClientMap.get(ws);

    if (!nxxWsClient) {
      return;
    }

    const deviceId = nxxWsClient.getDeviceId();

    // Only the Redis teardown can fail. Doing it first, on its own, keeps a
    // failure from skipping the local cleanup below — which would leak a client
    // reference per disconnect and drift `totalConnections` upward for good.
    try {
      if (deviceId) {
        await this.unregisterConnection(deviceId, nxxWsClient.id);
      }
    } catch (e) {
      if (e instanceof RedisDeviceInvalidParamsException) {
        NexxusWebsocketsTransportWorker.logger.error(`Error updating device on disconnect for device ID "${deviceId}"`, { error: e }, NexxusWebsocketsTransportWorker.loggerLabel);
      } else {
        NexxusWebsocketsTransportWorker.logger.error('Unexpected error on client disconnect', { error: e }, NexxusWebsocketsTransportWorker.loggerLabel);
      }
    }

    // Whether or not the Redis teardown worked: the socket is gone either way.
    if (deviceId) {
      this.registeredClients.delete(nxxWsClient.id);
    } else {
      this.unregisteredClients.delete(nxxWsClient);
    }

    this.wsToNexxusClientMap.delete(ws);

    NexxusWebsocketsTransportWorker.logger.info(
      `Client "${nxxWsClient.id}" disconnected with device ID: "${deviceId || 'null'}. Code ${code}, Reason: "${reason.toString()}"`,
      {
        deviceId: deviceId || null,
        code,
        reason: reason.toString()
      },
      NexxusWebsocketsTransportWorker.loggerLabel
    );

    for (const waiter of this.teardownWaiters) {
      waiter.pending.delete(nxxWsClient);

      if (waiter.pending.size === 0) {
        waiter.resolve();
      }
    }

    this.teardownWaiters = this.teardownWaiters.filter(waiter => waiter.pending.size > 0);
  }

  public async close(): Promise<void> {
    await super.close();

    if (this.serverClosed) {
      const err = await this.serverClosed;

      if (err) {
        throw err;
      }

      NexxusWebsocketsTransportWorker.logger.info('WebSocket server closed', NexxusWebsocketsTransportWorker.loggerLabel);
    }
  }

  /**
   * The answer to a plain HTTPS request on the TLS server: `426 Upgrade
   * Required`, as `ws` answers a plain HTTP request on a server it created.
   */
  private static answerUpgradeRequired(_req: IncomingMessage, res: ServerResponse): void {
    const body = STATUS_CODES[426] ?? 'Upgrade Required';

    res.writeHead(426, { 'Content-Length': Buffer.byteLength(body), 'Content-Type': 'text/plain' });
    res.end(body);
  }

  protected getOwnStats(): Promise<Omit<NexxusWebsocketsTransportWorkerStats, keyof NexxusBaseWorkerStats>> {
    return Promise.resolve({
      unregisteredClients: this.unregisteredClients.size,
      registeredClients: this.registeredClients.size,
      totalConnections: this.wsToNexxusClientMap.size
    });
  }
}
