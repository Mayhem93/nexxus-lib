import {
  ConfigCliArgs,
  ConfigEnvVars,
  NexxusBaseService,
  INexxusBaseServices,
  NexxusBaseLogger,
  NexxusConfig,
  NexxusApplication,
  NexxusConfigManager,
  NexxusConstructableServiceClass,
  NexxusFactoryServiceClass,
  NexxusManagementServer,
  MODEL_REGISTRY,
  FatalErrorException,
  InvalidConfigException,
  NexxusAclManager,
  authDetailKey,
  type NexxusUserDetailSchema,
  NexxusAclRole,
  DEFAULT_ACL_ROLE,
  DEFAULT_ACL_ROLE_ID,
  NexxusTokenUser,
  WinstonNexxusLogger,
  resolveConstructableServiceClass,
  resolveFactoryServiceClass,
  NexxusHubClient,
} from '@mayhem93/nexxus-core-lib';
import {
  NexxusDatabaseAdapter,
  NexxusDatabaseAdapterEvents,
  NexxusElasticsearchDb
} from '@mayhem93/nexxus-database-lib';
import {
  NexxusMessageQueueAdapter,
  NexxusMessageQueueAdapterEvents,
  NexxusRabbitMq
} from '@mayhem93/nexxus-message-queue-lib';
import {
  NexxusRedis
} from '@mayhem93/nexxus-redis';
import {
  RootRoute,
  DeviceRoute,
  UserRoute,
  SubscriptionRoute,
  ModelRoute,
  SessionRoute
} from './routes';
import {
  NotFoundMiddleware,
  ErrorMiddleware,
  RequestLoggerMiddleware,
  RequiredHeadersMiddleware,
  AppExistsMiddleware,
  AvailabilityMiddleware
} from './middlewares';
import {
  NexxusAuthStrategy,
  NexxusBaseAuthStrategyConfig,
  NexxusLocalAuthStrategy,
  NexxusGoogleAuthStrategy,
  NexxusAuthProviders
} from './auth';
import {
  NotFoundException,
  InvalidParametersException
} from './Exceptions';
import { NexxusApiRateLimit } from './RateLimit';
import { NexxusApiClientAddress } from './ClientAddress';
import { NexxusApiCors } from './Cors';

/**
 * Constructable type for `NexxusAuthStrategy` subclasses. Used to type the
 * per-name registry populated by `addAuthStrategy()` — the API stores classes
 * here and instantiates one per Application during init.
 *
 * Constructor args mirror `NexxusAuthStrategy`:
 *   - `config` — per-strategy config from `app.auth.strategies[name]`
 *   - `app`    — the owning Application. Carries the signing key, the token
 *                lifetime and the id the Passport registration is scoped by,
 *                so none of them can be passed inconsistently.
 */
export type NexxusAuthStrategyCtor = {
  new (
    config: NexxusBaseAuthStrategyConfig,
    app: NexxusApplication
  ): NexxusAuthStrategy;
  /** Class-level — true for OAuth-style strategies needing a `/callback` route. */
  readonly requiresCallback: boolean;
  /** Class-level — the detail fields this strategy owns, stored at `$auth_<name>`. */
  readonly userDetailSchema: NexxusUserDetailSchema;
};

import * as path from 'node:path';
import { readFileSync } from 'node:fs';
import { IncomingHttpHeaders, Server as HttpServer } from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

import Express from 'express';
import helmet from 'helmet';
import passport from 'passport';

export type NexxusApiHeaders = {
  'nxx-app-id'?: Readonly<string>;
  /**
   * The connection a request comes from, as the transport's `register` reply
   * named it: the one a subscription is for, or the one told how a create,
   * update or delete ended. Only connections of the token's own device can be
   * named.
   */
  'nxx-connection-id'?: Readonly<string>;
};

export interface NexxusApiRequest extends Express.Request {
  headers: NexxusApiHeaders & IncomingHttpHeaders;
  user?: NexxusApiUser;
  /**
   * Device this request was made from, taken from the verified token by
   * `AuthMiddleware`. Undefined when the caller presented no token, or a token
   * minted before a device was resolved for it.
   *
   * This is the ONLY trustworthy source of a device id. It replaced the
   * `nxx-device-id` header, which was a claim the client wrote and nothing
   * verified.
   */
  deviceId?: string;
  /**
   * The id a create, update or delete was given (see `NexxusApiRequestOrigin`).
   * Its `202` answer returns it, and its log line carries it.
   */
  requestId?: string;
  /**
   * Verified redirect-flow state, set by an OAuth strategy's `handleCallback`
   * once the signature has been checked and the nonce redeemed. The passport
   * verify callback reads it from here rather than re-parsing `req.query.state`,
   * so what it acts on is the verified payload and not attacker-supplied input.
   */
  authState?: {
    appId: string;
    userType: string;
  };
}

/**
 * The principal on a request, as carried by its token: no `details`.
 *
 * Defined in core (`NexxusTokenUser`) because the token shape is a contract
 * between packages — the API mints, the transport workers verify — and aliased
 * here so API code reads in API terms.
 */
export type NexxusApiUser = NexxusTokenUser;

/**
 * A user's account as clients get it: the token's user plus the `details` it
 * keeps, without the reserved `$` ones. What `/user/me`, `PUT /user` and the
 * sign-in replies answer.
 */
export type NexxusApiAccount = NexxusApiUser & { details: Record<string, unknown> };

export interface NexxusApiResponse extends Express.Response {}

/**
 * Runtime stats surfaced by `NexxusApi.getStats()`. Reports only API-process
 * state — the DB/MQ/Redis clients' stats are Hub's own concern (Hub
 * connects to those services directly and calls their `getStats()` itself).
 * Logger IS nested here because it runs in-process with the API, not as an
 * external service Hub touches.
 */
export type NexxusApiStats = {
  uptime: number;
  port: number;
  loadedApps: number;
  authStrategies: Array<string>;
  authEnabled: boolean;
  logger: Record<string, unknown>;
};

export type NexxusApiConfig = {
  name: string;
  port: number;
  /**
   * Class name of the logger service. Built-in `WinstonNexxusLogger` is
   * resolved transparently; any other value is treated as an npm package
   * that default-exports a `NexxusBaseService` subclass with an async
   * `.create()` factory.
   */
  logger: string;
  /**
   * Class name of the database adapter. Built-in `NexxusElasticsearchDb` is
   * resolved transparently; any other value is treated as an npm package.
   */
  database: string;
  /**
   * Class name of the message-queue adapter. Built-in `NexxusRabbitMq` is
   * resolved transparently; any other value is treated as an npm package.
   */
  message_queue: string;
  ssl?: {
    sslKeyPath: string;
    sslCertPath: string;
  };
  /** Largest request body, in bytes, the API reads; a larger one is answered `413`. */
  maxBodySize?: number;
  /**
   * The most items a create or a delete takes, and the most patches an update
   * or `PUT /user` takes, 10–100. Default `20`.
   */
  maxBatchSize?: number;
  /**
   * How many proxies in front of the API add the client's address to
   * `X-Forwarded-For`. The client's address is then the one that many entries
   * from the header's right end. With `0` (the default) it is the address the
   * connection comes from, and the header is ignored.
   */
  trustProxy?: number;
  /** Browser pages on other origins that may call the API (CORS). */
  cors?: {
    /** Exact origins, such as `https://app.example.com`, or `*` for any. Default: none. */
    origins?: string[];
  };
  /**
   * Rate limiting of API requests, for every application. A field an
   * application sets in its own `rateLimit` wins over the one here.
   */
  rateLimit?: {
    /** Whether requests are limited. Default `false`. */
    enabled?: boolean;
    /** Multiplies the base limit of every limited route, 1–100. Default `1`. */
    factor?: number;
  };
  /**
   * Auth at the deployment level is now just the list of strategy types this
   * API supports. Per-strategy config (clientID, clientSecret, etc.) and the
   * JWT secret live on each Application document — see `INexxusApplication.auth`.
   */
  auth?: {
    availableStrategies: string[];
  }
  /**
   * Management HTTP server config. Every node runs one for observability
   * (`/stats` endpoint, bearer-auth). Consumed by external tools (CLI,
   * monitoring, humans) and optionally by Hub for out-of-band fresh-stats
   * pulls. See `NexxusManagementServer` for the endpoint contract.
   */
  management: {
    port: number;
    token: string;
  };
  /**
   * Optional Hub coordinates. When present, the API registers itself with
   * Hub during `init()` and de-registers during `close()` — Hub is a soft
   * dependency, so any register/unregister failure is logged and swallowed.
   * Omit the whole block to run the node standalone (useful for local dev).
   * See `HubClient.registerNode` for the wire contract.
   */
  hub?: {
    endpoint: string;
    token: string;
  };
} & NexxusConfig;

interface ApiServices extends INexxusBaseServices {
  database: NexxusDatabaseAdapter<NexxusConfig, NexxusDatabaseAdapterEvents>;
  messageQueue: NexxusMessageQueueAdapter<NexxusConfig, NexxusMessageQueueAdapterEvents, any>;
  redis: NexxusRedis;
};

export class NexxusApi extends NexxusBaseService<NexxusApiConfig, {}, NexxusApiStats> {
  public static logger: NexxusBaseLogger<any>;
  public static database: NexxusDatabaseAdapter<NexxusConfig, NexxusDatabaseAdapterEvents>;
  public static messageQueue: NexxusMessageQueueAdapter<NexxusConfig, NexxusMessageQueueAdapterEvents, any>;
  public static redis: NexxusRedis;
  public static instance: NexxusApi;

  protected static cliArgs: ConfigCliArgs = [];
  protected static envVars: ConfigEnvVars = [
    {
      name: 'API_PORT',
      location: 'port',
      type: 'int'
    },
    {
      name: 'API_MANAGEMENT_PORT',
      location: 'management.port',
      type: 'int'
    },
    {
      name: 'API_MANAGEMENT_TOKEN',
      location: 'management.token',
      type: 'string'
    }
  ];

  protected static configRootKey: string = 'app';
  protected static schemaPath: string = path.join(__dirname, '../../src/schemas/api.schema.json');

  /**
   * Adapter classes this deployment ships as static dependencies. Config
   * values matching a key here are resolved directly to the class; other
   * values are treated as npm package names and dynamic-imported by the
   * shared resolver in core-lib.
   *
   * Two maps so the constructable-vs-factory split is enforced at the type
   * level — logger goes through the factory resolver, DB/MQ through the
   * constructable one.
   */
  private static readonly builtinFactoryServices: Record<string, NexxusFactoryServiceClass> = {
    [WinstonNexxusLogger.name]: WinstonNexxusLogger,
  };

  private static readonly builtinConstructableServices: Record<string, NexxusConstructableServiceClass> = {
    [NexxusElasticsearchDb.name]: NexxusElasticsearchDb,
    [NexxusRabbitMq.name]:        NexxusRabbitMq,
  };

  private express: Express.Express;
  private server : HttpServer | https.Server | null = null;
  private httpsServer?: https.Server;
  private managementServer: NexxusManagementServer | null = null;
  /**
   * Fresh uuid v4 minted at Hub registration time and held for the process
   * lifetime so `close()` can send the matching de-register. Set only when
   * the register-retry promise resolves — stays `null` while retry is
   * still attempting or when `config.hub` is absent, and the de-register
   * path is a no-op in both cases.
   */
  private nodeId: string | null = null;
  /**
   * Hub client instance held for this process lifetime. Constructed in
   * `registerWithHub()`, disposed at the start of `close()` so any
   * in-flight register retry halts, then used one more time by
   * `unregisterFromHub()` for the DELETE (which doesn't retry, so
   * dispose doesn't interfere).
   */
  private hubClient: NexxusHubClient | null = null;
  /**
   * Registry of auth strategy CLASSES, keyed by strategy name. Populated by
   * `addAuthStrategy()` before `init()`. Per-application strategy INSTANCES
   * are created lazily during init from these classes.
   */
  private authStrategyClasses: Map<string, NexxusAuthStrategyCtor> = new Map();
  /**
   * Per-application strategy instances, keyed by `${appId}|${strategyName}`.
   * Built by `setupAppAuthStrategies()` during `init()` after `loadApps()`.
   * Each instance was constructed with that app's per-strategy config, which
   * went through the strategy class's own AJV schema validation.
   */
  private appAuthStrategies: Map<string, NexxusAuthStrategy> = new Map();
  private static readonly loadedApps: Map<string, NexxusApplication> = new Map();
  private static loggerLabel: Readonly<string> = 'NxxApi';
  /** `maxBodySize` when the config doesn't set it. */
  private static readonly DEFAULT_MAX_BODY_SIZE = 65_536;
  /** `trustProxy` when the config doesn't set it: the address of the connection. */
  private static readonly DEFAULT_TRUST_PROXY = 0;
  /** `cors.origins` when the config doesn't set it: no other origin. */
  private static readonly DEFAULT_CORS_ORIGINS: readonly string[] = [];

  /**
   * Per-service connection state. Kept up-to-date by the `'connect'`/
   * `'disconnect'` listeners wired in the constructor. `isAvailable`
   * derives from the AND across all three — the availability middleware
   * reads that on every incoming request and 503s when it's false.
   */
  private serviceState: { db: boolean; mq: boolean; redis: boolean } = {
    db: false,
    mq: false,
    redis: false,
  };

  /**
   * Callers awaiting the first "all services connected" transition. Resolved
   * and cleared the moment `isAvailable` flips true. `init()` uses this to
   * block until every upstream is up — after that, availability is a live
   * state read on each request, not a one-shot promise.
   */
  private allConnectedResolvers: Array<() => void> = [];

  /**
   * Used to determine whether the services have been closed due to API close()
   * being called.
   */
  private closing: boolean = false;

  constructor(services: ApiServices) {
    super(services.configManager.getConfig('app') as NexxusApiConfig);

    if (!(services.logger instanceof NexxusBaseLogger)) {
      throw new FatalErrorException('Logger service is not an instance of NexxusBaseLogger');
    }

    if (!(services.database instanceof NexxusDatabaseAdapter)) {
      throw new FatalErrorException('Database service is not an instance of NexxusDatabaseAdapter');
    }

    if (!(services.messageQueue instanceof NexxusMessageQueueAdapter)) {
      throw new FatalErrorException('Message Queue service is not an instance of NexxusMessageQueueAdapter');
    }

    if (!(services.redis instanceof NexxusRedis)) {
      throw new FatalErrorException('Redis service is not an instance of NexxusRedis');
    }

    NexxusApi.logger = services.logger;
    NexxusApi.database = services.database;
    NexxusApi.messageQueue = services.messageQueue;
    NexxusApi.redis = services.redis;

    // Wire connect/disconnect listeners BEFORE anything calls the services'
    // connect() — so no first-connect event gets fired-and-missed. From here
    // on, `this.serviceState` mirrors the upstream reality; the availability
    // middleware and `init()`'s wait-for-all-connected both read it.
    services.database.on('connect',    () => this.markServiceUp('db'));
    services.database.on('disconnect', () => this.markServiceDown('db'));
    services.messageQueue.on('connect',    () => this.markServiceUp('mq'));
    services.messageQueue.on('disconnect', () => this.markServiceDown('mq'));
    services.redis.on('connect',    () => this.markServiceUp('redis'));
    services.redis.on('disconnect', () => this.markServiceDown('redis'));

    this.express = Express();
    this.express.disable("x-powered-by");
    // What `req.ip` resolves to. A hop count, read from the right end of
    // `X-Forwarded-For`: proxies append, so only the entries they added can be
    // trusted, and anything further left is whatever the client sent.
    this.express.set('trust proxy', this.config.trustProxy ?? NexxusApi.DEFAULT_TRUST_PROXY);

    if (this.config.ssl !== undefined) {
      this.httpsServer = https.createServer({
        key: readFileSync(this.config.ssl.sslKeyPath),
        cert: readFileSync(this.config.ssl.sslCertPath)
      }, this.express);
    }

    NexxusApi.instance = this;
  }

  /**
   * `true` when all upstream services (DB, MQ, Redis) are currently
   * reporting connected. Middleware reads this at request time so the
   * check reflects live state, not the state at request-wiring time.
   */
  public get isAvailable(): boolean {
    return this.serviceState.db && this.serviceState.mq && this.serviceState.redis;
  }

  private markServiceUp(name: 'db' | 'mq' | 'redis'): void {
    if (this.serviceState[name]) {
      return;
    }

    this.serviceState[name] = true;
    NexxusApi.logger.info(`Upstream service "${name}" connected`, NexxusApi.loggerLabel);

    if (this.isAvailable) {
      const resolvers = this.allConnectedResolvers;

      this.allConnectedResolvers = [];

      for (const resolve of resolvers) resolve();
    }
  }

  private markServiceDown(name: 'db' | 'mq' | 'redis'): void {
    if (!this.serviceState[name]) {
      return;
    }

    this.serviceState[name] = false;

    if (!this.closing) {
      NexxusApi.logger.warn(
        `Upstream service "${name}" disconnected — API is now unavailable until it reconnects`,
        NexxusApi.loggerLabel,
      );
    }
  }

  /**
   * Returns once every upstream service has emitted `'connect'`. Resolves
   * immediately if we're already fully connected. No timeout — callers who
   * want one should wrap this in `Promise.race`.
   */
  private waitUntilAllConnected(): Promise<void> {
    if (this.isAvailable) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.allConnectedResolvers.push(resolve);
    });
  }

  public async init(): Promise<void> {
    NexxusApi.logger.info('Initializing API service...', NexxusApi.loggerLabel);

    // Fire off every upstream service's connect() in parallel. The listeners
    // wired in the constructor pick up each `'connect'` event and update
    // state; `waitUntilAllConnected()` returns once all three are up. We
    // catch each promise so a service that rejects (e.g. MQ fatal auth
    // failure) surfaces via Promise.all's error rather than an unhandled
    // rejection while another service is still connecting.
    const connectPromises = [
      NexxusApi.database.connect(),
      NexxusApi.messageQueue.connect(),
      NexxusApi.redis.init(),
    ];

    await Promise.all([Promise.all(connectPromises), this.waitUntilAllConnected()]);

    NexxusApi.logger.info('All upstream services connected', NexxusApi.loggerLabel);

    this.express.use(RequestLoggerMiddleware as Express.RequestHandler);

    // Ahead of everything that can answer: a browser on another origin reads a
    // response, errors and 503s included, only if it carries the CORS headers,
    // and a preflight is answered before auth and rate limits ever see it.
    this.express.use(NexxusApiCors.middleware(this.config.cors?.origins ?? NexxusApi.DEFAULT_CORS_ORIGINS));

    // Behind proxies, the client's address comes out of `X-Forwarded-For`:
    // ports go before anything reads it.
    if ((this.config.trustProxy ?? NexxusApi.DEFAULT_TRUST_PROXY) > 0) {
      this.express.use(NexxusApiClientAddress.stripForwardedPorts as Express.RequestHandler);
    }

    this.express.use(helmet({
      xDownloadOptions: false,
      xXssProtection: false,
      xDnsPrefetchControl: false,
      xFrameOptions: false,
      originAgentCluster: false,
      referrerPolicy: { policy: 'same-origin' },
      strictTransportSecurity: this.config.ssl !== undefined ? {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true
      } : false
    }));
    const maxBodySize = this.config.maxBodySize ?? NexxusApi.DEFAULT_MAX_BODY_SIZE;

    this.express.use(Express.json({ limit: maxBodySize }));
    this.express.use(Express.urlencoded({ extended: true, limit: maxBodySize }));

    // Availability gate — runs AFTER helmet + body parsers so every 503
    // response still carries the standard security headers and any code
    // downstream (including the error middleware) sees a parsed body.
    // Reads `isAvailable` live on every request; short-circuits via
    // next(err) → ErrorMiddleware when any upstream is currently down,
    // skipping the routes.
    this.express.use(AvailabilityMiddleware(() => this.isAvailable) as Express.RequestHandler);

    await this.loadAvailableStrategies();
    await this.loadApps();

    new RootRoute(this.express);
    // Mounted whether or not any strategy is: applications without
    // authentication refresh and log out too.
    new SessionRoute(this.express);

    // Cross-validation + per-app instantiation runs whether or not strategies
    // are registered — that's how an Application with `authEnabled: true` but
    // no available strategies trips a clear error instead of silently serving
    // requests it can't authenticate.
    this.setupAppAuthStrategies();

    if (this.authStrategyClasses.size > 0) {
      this.express.use(passport.initialize());
      this.registerAuthRoutes();
    }

    new DeviceRoute(this.express);
    new UserRoute(this.express);
    new SubscriptionRoute(this.express);
    new ModelRoute(this.express);

    this.express.use(NotFoundMiddleware);
    this.express.use(ErrorMiddleware);

    if (this.config.ssl !== undefined && this.httpsServer) {
      this.server = this.httpsServer;

      this.httpsServer.listen(this.config.port);
    } else {
      this.server = this.express.listen(this.config.port);
    }

    // AWAIT the socket actually accepting, rather than just scheduling the
    // listen. `listen()` returns immediately, so without this `init()` resolves
    // while connections are still being refused — and the next thing it does is
    // register with Hub, advertising a port this node can't yet serve. A bind
    // failure (EADDRINUSE) also surfaces here as a rejection instead of an
    // unhandled 'error' event: `once()` rejects when 'error' comes first.
    if (!this.server.listening) {
      await once(this.server, 'listening');
    }

    NexxusApi.logger.info(
      `API service is listening on port ${this.config.port}`,
      NexxusApi.loggerLabel,
    );

    // Boot the management HTTP server last, once every other subsystem is
    // wired. `getStats()` responses will reflect a fully-initialized node.
    this.managementServer = new NexxusManagementServer(this, this.config.management);

    await this.managementServer.start();

    NexxusApi.logger.info(`Management server listening on port ${this.config.management.port}`, NexxusApi.loggerLabel);

    this.registerWithHub();
  }

  /**
   * Kick off the Hub-register retry loop. No-op when `config.hub` is
   * absent — nodes without a `hub` block run standalone (local dev).
   *
   * Non-blocking: returns as soon as the loop is scheduled. The first
   * attempt fires immediately; subsequent attempts every 30s until
   * success. `close()` stops the loop via the stored handle.
   *
   * `this.nodeId` is set only on the FIRST successful attempt (from the
   * `onSuccess` callback), so `unregisterFromHub()` correctly no-ops
   * while we're still retrying or if we never register.
   */
  private registerWithHub(): void {
    if (!this.config.hub) {
      return;
    }

    const pendingNodeId = randomUUID();

    this.hubClient = new NexxusHubClient(this.config.hub, NexxusApi.logger);

    // Fire-and-forget: the client retries internally until Hub is reachable
    // (logging each failed attempt at `warn` from inside `retryUntilSuccess`),
    // so we don't need our own onError callback here. On first success the
    // promise resolves once — we capture the id then. A rejection reaches us
    // only if `dispose()` interrupts the retry loop during shutdown; log at
    // debug and move on.
    void this.hubClient.registerNode(async () => ({
      id: pendingNodeId,
      role: 'api',
      privateIpAddress: NexxusHubClient.discoverPrivateIpAddress(),
      managementPort: this.config.management.port,
      dependencies: NexxusHubClient.readNexxusDependencies(),
      stats: await this.getStats(),
    })).then((payload) => {
      this.nodeId = payload.id;
      NexxusApi.logger.info(
        `Registered with Hub as ${payload.id}`,
        NexxusApi.loggerLabel
      );
    }).catch((err: Error) => {
      NexxusApi.logger.debug(
        `Hub registration abandoned: ${err.message}`,
        NexxusApi.loggerLabel
      );
    });
  }

  /**
   * API-process stats snapshot. Cheap — reads in-memory state (loaded apps,
   * registered auth strategies) plus `process.uptime()`. The nested `logger`
   * stats add one call to the plugged-in logger's own `getStats()`, which
   * for the built-in Winston logger is also in-memory (see
   * `WinstonNexxusLogger.getStats`). No external I/O.
   */
  public async getStats(): Promise<NexxusApiStats> {
    return {
      uptime: process.uptime(),
      port: this.config.port,
      loadedApps: NexxusApi.loadedApps.size,
      authStrategies: [...this.authStrategyClasses.keys()],
      authEnabled: this.authStrategyClasses.size > 0,
      logger: await NexxusApi.logger.getStats(),
    };
  }

  public async close(): Promise<void> {
    this.closing = true;
    NexxusApi.logger.info('Closing API service...', NexxusApi.loggerLabel);

    // Halt any still-in-flight register retry. dispose() flips a flag the
    // retry loop checks at each iteration; the pending register promise
    // rejects (caught in registerWithHub). No effect if register already
    // succeeded — the retry loop was inactive.
    this.hubClient?.dispose();

    // Tell Hub we're going down before we tear anything else down, so a
    // watching operator sees the entry disappear before local ports close.
    // Uses the same client; unregisterNode doesn't retry so dispose() is fine.
    await this.unregisterFromHub();
    this.hubClient = null;

    await this.managementServer?.close();
    this.managementServer = null;

    if (this.server) {
      await new Promise<void>((resolve, reject) => {
        this.server?.close((err?: Error) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    }

    // Upstream service shutdown happens AFTER the HTTP server has stopped
    // accepting + drained in-flight requests — closing them earlier would
    // yank the rug out from under handlers still finishing. Runs the three
    // closes in parallel via `allSettled` so one broker being sticky
    // doesn't block the others from shutting down cleanly.
    const results = await Promise.allSettled([
      NexxusApi.database.disconnect(),
      NexxusApi.messageQueue.disconnect(),
      NexxusApi.redis.close(),
    ]);

    for (const [i, r] of results.entries()) {
      if (r.status === 'rejected') {
        const name = ['database', 'messageQueue', 'redis'][i];

        NexxusApi.logger.warn(
          `Upstream service "${name}" failed to close cleanly: ${(r.reason as Error)?.message ?? r.reason}`,
          NexxusApi.loggerLabel,
        );
      }
    }

    NexxusApi.logger.info('API service has been closed', NexxusApi.loggerLabel);

    return Promise.resolve();
  }

  /**
   * Counterpart to `registerWithHub`. No-op when we never got a `nodeId`
   * (Hub absent or register failed). Any failure here is logged and
   * swallowed — worst case is a leaked entry that clears on the next Hub
   * restart, which the design deliberately accepts.
   */
  private async unregisterFromHub(): Promise<void> {
    if (this.nodeId === null || !this.hubClient) {
      return;
    }

    try {
      await this.hubClient.unregisterNode(this.nodeId);
      NexxusApi.logger.info('Unregistered from Hub', NexxusApi.loggerLabel);
    } catch (err) {
      NexxusApi.logger.warn(
        `Failed to unregister from Hub — leaving entry to leak: ${(err as Error).message}`,
        NexxusApi.loggerLabel
      );
    } finally {
      this.nodeId = null;
    }
  }

  public getConfig(): NexxusApiConfig {
    return this.config;
  }

  public hasAuthStrategy(strategyName: NexxusAuthProviders): boolean {
    return this.authStrategyClasses.has(strategyName);
  }

  /**
   * Walks `config.auth.availableStrategies` and loads each strategy class
   * into the registry. The config IS the source of truth for which auth
   * strategies this deployment supports — there's no value in making the
   * consumer iterate it manually before calling `init()`.
   */
  private async loadAvailableStrategies(): Promise<void> {
    const availableStrategies = this.config.auth?.availableStrategies ?? [];

    for (const name of availableStrategies) {
      await this.addAuthStrategy(name);
    }
  }

  /**
   * Loads one auth strategy CLASS by name into the registry. Called from
   * `loadAvailableStrategies()` once per entry in `config.auth.availableStrategies`.
   *
   * Resolution:
   *   - `'local'` / `'google'` → built-in classes (no dynamic import).
   *   - anything else → `await import(name)`, expect the package to default-
   *     export (or be) a class extending `NexxusAuthStrategy`.
   *
   * Failures are wrapped in `InvalidConfigException` with an actionable
   * message so operators see "is it installed?" rather than `ERR_MODULE_NOT_FOUND`.
   */
  private async addAuthStrategy(name: string): Promise<void> {
    // A strategy's routes are `/auth/<name>`, and a third-party strategy's name is
    // its package name — so one could land on a built-in session route.
    if (SessionRoute.RESERVED_NAMES.has(name)) {
      throw new InvalidConfigException(
        `Auth strategy name "${name}" is reserved: /auth/${name} is a built-in route`
      );
    }

    if (this.authStrategyClasses.has(name)) {
      NexxusApi.logger.warn(`Auth strategy already registered: ${name}`, NexxusApi.loggerLabel);

      return;
    }

    let StrategyCtor: NexxusAuthStrategyCtor;

    switch (name) {
      case 'local':
        StrategyCtor = NexxusLocalAuthStrategy;

        break;

      case 'google':
        StrategyCtor = NexxusGoogleAuthStrategy as unknown as NexxusAuthStrategyCtor;

        break;

      default: {
        let mod: any;

        try {
          mod = await import(name);
        } catch (e) {
          throw new InvalidConfigException(
            `Auth strategy package "${name}" could not be loaded — make sure it's installed. Underlying error: ${(e as Error).message}`
          );
        }

        let Ctor: any;

        if (typeof mod.default === 'function') {
          Ctor = mod.default;
        } else if (typeof mod === 'function') {
          Ctor = mod;
        } else {
          throw new InvalidConfigException(
            `Could not find an auth strategy class in package "${name}". The package must default-export a class extending NexxusAuthStrategy.`
          );
        }

        if (!(Ctor.prototype instanceof NexxusAuthStrategy)) {
          throw new InvalidConfigException(
            `Auth strategy class from package "${name}" must extend NexxusAuthStrategy.`
          );
        }

        StrategyCtor = Ctor;
      }
    }

    this.authStrategyClasses.set(name, StrategyCtor);
    NexxusApi.logger.info(`Registered auth strategy class: ${name}`, NexxusApi.loggerLabel);
  }

  /**
   * Lookup key for the per-application strategy cache. Composite of appId and
   * strategy name so the same strategy type (e.g. 'google') can have distinct
   * instances per tenant.
   */
  private static appAuthStrategyKey(appId: string, strategyName: string): string {
    return `${appId}|${strategyName}`;
  }

  /**
   * Registers `POST /auth/<name>` (and `GET /auth/<name>/callback` for OAuth-
   * style strategies) per registered strategy CLASS. One URL path per strategy
   * type — tenant scoping happens in the handler via header lookup.
   *
   * Handler dispatch:
   *   1. POST /auth/<name>          — `nxx-app-id` header → cache lookup →
   *                                   404 if absent → delegate to handleAuth
   *   2. GET  /auth/<name>/callback — appId from the OAuth `state` param
   *                                   (convention: "<appId>|<userType>") →
   *                                   cache lookup → 404 if absent → handleCallback
   *
   * Failure modes are thrown as `NexxusApiException`s (`NotFoundException`,
   * `InvalidParametersException`) and flow through the standard `ErrorMiddleware`
   * — same JSON shape and logging as every other route. Multi-tenant convention:
   * don't leak whether the app exists or whether the strategy is supported
   * deployment-wide, so an unconfigured (app, strategy) pair is a 404.
   */
  private registerAuthRoutes(): void {
    for (const [name, Ctor] of this.authStrategyClasses) {
      const requiresCallback = Ctor.requiresCallback;

      this.express.post(
        `/auth/${name}`,
        RequiredHeadersMiddleware('nxx-app-id') as Express.RequestHandler,
        AppExistsMiddleware() as Express.RequestHandler,
        NexxusApiRateLimit.limiter('POST /auth/{strategy}'),
        (req, res, next) => {
          const appId = req.headers['nxx-app-id'] as string;
          const strategy = this.getAppAuthStrategy(appId, name);

          if (!strategy) {
            return next(new NotFoundException(`Auth strategy "${name}" is not available for this application`));
          }

          return strategy.handleAuth(req, res, next);
        }
      );

      if (requiresCallback) {
        // Not rate limited: a forged `state` fails its signature check before
        // any I/O, and a valid one is single-use and comes only from the
        // limited `POST /auth/<name>`.
        this.express.get(`/auth/${name}/callback`, (req, res, next) => {
          // OAuth providers redirect here. The `nxx-app-id` header isn't
          // available on callbacks — they come from the provider's redirect,
          // not from the client — so the appId rides in the signed `state`.
          //
          // This read is UNVERIFIED, and can only be: verifying the signature
          // needs the app's secret, and finding the app is what we're doing.
          // So it selects which key to check against, nothing more — a forged
          // appId picks a different key and the strategy's own `verifyState`
          // then rejects it.
          const state = req.query.state as string | undefined;

          if (!state) {
            return next(new InvalidParametersException('Missing state parameter'));
          }

          const appId = NexxusAuthStrategy.peekStateAppId(state);

          if (!appId) {
            return next(new InvalidParametersException('Malformed state parameter'));
          }

          const strategy = this.getAppAuthStrategy(appId, name);

          if (!strategy) {
            return next(new NotFoundException(`Auth strategy "${name}" is not available for this application`));
          }

          return strategy.handleCallback(req, res, next);
        });
      }

      NexxusApi.logger.debug(`Registered auth route: /auth/${name}${requiresCallback ? ' (+callback)' : ''}`, NexxusApi.loggerLabel);
    }
  }

  /**
   * Per-application strategy instance, or `undefined` if the (appId, strategy)
   * pair isn't configured. Route handlers use this — `undefined` is
   * the signal to 404 the auth route for that tenant.
   */
  public getAppAuthStrategy(appId: string, strategyName: string): NexxusAuthStrategy | undefined {
    return this.appAuthStrategies.get(NexxusApi.appAuthStrategyKey(appId, strategyName));
  }

  /**
   * Validates per-app auth wiring and instantiates the strategy objects.
   * Called from `init()` after `loadAvailableStrategies()` and `loadApps()`.
   *
   * Validation:
   *   - Every app with `authEnabled: true` must declare each of its strategy
   *     keys within `availableStrategies` (an app can't reach for a strategy
   *     the deployment doesn't support).
   *
   *   (The reverse — every `availableStrategies` entry having a class — is
   *   already guaranteed by `loadAvailableStrategies()`; an unloadable name
   *   throws there with an actionable error.)
   *
   * Instantiation:
   *   - For each (app, strategy) pair, construct the strategy with that app's
   *     per-strategy config and register it with Passport. The strategy base
   *     class's AJV validation fires in the constructor — any malformed config
   *     throws here, at startup, naming the application and the strategy.
   *   - Cached by `${appId}|${strategyName}` for route handler lookups.
   *
   * Any failure is fatal — the API refuses to start with inconsistent auth
   * config rather than serving requests with surprises.
   */
  private setupAppAuthStrategies(): void {
    const availableStrategies = this.config.auth?.availableStrategies ?? [];

    for (const [appId, app] of NexxusApi.loadedApps) {
      if (!app.hasAuthEnabled()) {
        continue;
      }

      const appAuth = app.getData().auth;

      // Defensive — the Application constructor enforces this on construction,
      // so reaching here means an Application was built via a path that bypassed it.
      if (!appAuth) {
        throw new FatalErrorException(
          `Application "${appId}" has authEnabled=true but no auth block. Fix the document and restart.`
        );
      }

      // Detail fields the app's strategies own, folded into every user type's
      // detail schema below. Built alongside the instances so an app that
      // enables a strategy gets its `$auth_*` namespace in the same pass.
      const authDetailSchema: NexxusUserDetailSchema = {};

      for (const [strategyName, strategyConfig] of Object.entries(appAuth.strategies)) {
        if (!availableStrategies.includes(strategyName)) {
          throw new FatalErrorException(
            `Application "${appId}" declares auth strategy "${strategyName}" but it is not in api.auth.availableStrategies (${availableStrategies.join(', ') || 'empty'})`
          );
        }

        const StrategyCtor = this.authStrategyClasses.get(strategyName)!;
        let instance: NexxusAuthStrategy;

        // Both steps can refuse the app's config — the strategy's own schema in
        // the constructor, the underlying Passport strategy on registration —
        // and neither error says which application it came from.
        try {
          instance = new StrategyCtor(strategyConfig as NexxusBaseAuthStrategyConfig, app);

          // Wire passport.use(passportName, ...) for THIS instance. Each
          // strategy's `passportName` is `${name}:${appId}`, so two apps using
          // the same strategy type get isolated Passport registrations.
          instance.initializePassport();
        } catch (err) {
          throw new FatalErrorException(
            `Application "${appId}", auth strategy "${strategyName}": ${(err as Error).message}`
          );
        }

        const ownDetails = StrategyCtor.userDetailSchema;

        // A strategy that learns nothing about the user (local) contributes no
        // namespace at all, rather than an empty object nothing can be stored in.
        if (Object.keys(ownDetails).length > 0) {
          authDetailSchema[authDetailKey(strategyName)] = {
            type: 'object',
            required: false,
            properties: ownDetails
          };
        }

        this.appAuthStrategies.set(NexxusApi.appAuthStrategyKey(appId, strategyName), instance);

        NexxusApi.logger.debug(
          `Instantiated auth strategy "${strategyName}" for application "${appId}"`,
          NexxusApi.loggerLabel
        );
      }

      // Hand the merged namespaces to the Application so every reader of a
      // detail schema — patch validation, username lookup, device linking —
      // sees the same shape. Same pattern as `setRoleManagers`.
      app.setAuthDetailSchema(authDetailSchema);
    }
  }

  /**
   * Resolves + registers a factory-style service (currently just the logger).
   * Config value is looked up in `builtinFactoryServices` first; a miss falls
   * through to dynamic import against the app's install tree. Registration is
   * batched — the next `configManager.validateServices()` call picks up the
   * resolved class's schema.
   */
  public static async resolveFactoryService(
    configManager: NexxusConfigManager,
    configuredName: string
  ): Promise<NexxusFactoryServiceClass> {
    const cls = await resolveFactoryServiceClass(configuredName, NexxusApi.builtinFactoryServices);

    configManager.registerService(cls);

    return cls;
  }

  /**
   * Resolves + registers a constructable service (database, message queue).
   * Same lookup-then-import shape as `resolveFactoryService`, minus the
   * `create()` requirement.
   */
  public static async resolveConstructableService(
    configManager: NexxusConfigManager,
    configuredName: string
  ): Promise<NexxusConstructableServiceClass> {
    const cls = await resolveConstructableServiceClass(configuredName, NexxusApi.builtinConstructableServices);

    configManager.registerService(cls);

    return cls;
  }

  private async loadApps(): Promise<void> {
    const results = await NexxusApi.database.searchItems({ type: MODEL_REGISTRY.application });

    for (let app of results) {
      NexxusApi.loadedApps.set(app.getData().id as string, app);
    }

    NexxusApi.logger.info(`Loaded ${NexxusApi.loadedApps.size} applications into API service`, NexxusApi.loggerLabel);

    await NexxusApi.loadAclRoles();
  }

  /**
   * Load each ACL-enabled app's roles from its `acl` index and attach one
   * `NexxusAclManager` per role to the app (keyed by role name). The framework
   * default role is always created in-memory; a persisted role reusing the
   * default id is ignored (the default is not overridable). Finally, validate
   * that every `userTypes[*].roles` reference resolves to a loaded role.
   *
   * Runs one query per ACL-enabled app, in parallel.
   */
  private static async loadAclRoles(): Promise<void> {
    const aclApps = [...NexxusApi.loadedApps.values()].filter(app => app.isAclEnabled());

    await Promise.all(aclApps.map(async app => {
      const appId = app.getData().id as string;
      const dbRoles = await NexxusApi.database.searchItems({ appId, type: MODEL_REGISTRY.acl });

      const defaultRole = new NexxusAclRole({ ...DEFAULT_ACL_ROLE, appId });

      defaultRole.validateAgainstSchema(app);

      const managers: NexxusAclManager[] = [ new NexxusAclManager(defaultRole) ];

      for (const role of dbRoles) {
        if (role.getName() === DEFAULT_ACL_ROLE_ID) {
          NexxusApi.logger.warn(
            `Ignoring role "${DEFAULT_ACL_ROLE_ID}" persisted for app "${appId}" — the default role cannot be overridden`,
            NexxusApi.loggerLabel,
          );

          continue;
        }

        role.validateAgainstSchema(app);
        managers.push(new NexxusAclManager(role));
      }

      app.setRoleManagers(managers);

      // Fail fast on dangling role references so a typo surfaces at boot.
      const userTypes = app.getUserTypes() ?? {};

      for (const [userType, cfg] of Object.entries(userTypes)) {
        for (const roleName of cfg.roles ?? []) {
          if (!app.getRoleManager(roleName)) {
            throw new FatalErrorException(
              `Application "${appId}" user type "${userType}" references unknown ACL role "${roleName}"`
            );
          }
        }
      }

      NexxusApi.logger.debug(
        `Loaded ${managers.length} ACL role(s) for app "${appId}"`,
        NexxusApi.loggerLabel,
      );
    }));
  }

  public static getStoredApp(appId: string): NexxusApplication | undefined {
    return NexxusApi.loadedApps.get(appId);
  }
}
