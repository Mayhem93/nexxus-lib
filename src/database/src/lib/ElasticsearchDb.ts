import {
  NexxusDatabaseAdapter,
  NexxusDatabaseAdapterEvents,
  NexxusDatabaseAdapterStats,
  NexxusDbCountOptions,
  NexxusDbGetOptions,
  NexxusDbSearchOptions,
  NexxusDbUpdateOptions,
  NexxusDbDeleteOptions,
  NexxusDbItemResults
} from './DatabaseAdapter';
import { NexxusElasticsearchDbBootstrapper } from './ElasticsearchDbBootstrapper';
import { NexxusDatabaseItemsFailedException, type NexxusDatabaseItemFailure } from './Exceptions';
import {
  NexxusConfig,
  ConfigCliArgs,
  ConfigEnvVars,
  NexxusBaseModel,
  INexxusBaseServices,
  type INexxusBaseModel,
  type AnyNexxusModel,
  type AnyNexxusModelData,
  NexxusApplication,
  INexxusApplication,
  NexxusAppModel,
  INexxusAppModel,
  NexxusUser,
  INexxusUser,
  NexxusSetting,
  INexxusSetting,
  NexxusAclRole,
  INexxusAclRole,
  NexxusJsonPatch,
  type NexxusJsonPatchRemoveValue,
  NexxusFilterQuery,
  NexxusLogicalOperator,
  NEXXUS_PREFIX_LC,
  isBuiltinModel
} from '@mayhem93/nexxus-core-lib';

import * as ElasticSearch from '@elastic/elasticsearch';
import type { estypesWithBody } from '@elastic/elasticsearch';

type BulkOperationBase = estypesWithBody.BulkOperationBase;
type BulkOperationContainer = estypesWithBody.BulkOperationContainer;
type BulkUpdateAction = estypesWithBody.BulkUpdateAction;
type QueryDslQueryContainer = estypesWithBody.QueryDslQueryContainer;
type QueryDslBoolQuery = estypesWithBody.QueryDslBoolQuery;
type ErrorCause = estypesWithBody.ErrorCause;

import * as path from 'node:path';

type ElasticsearchConfig = {
  host: string;
  port: number;
  user: string;
  password: string;
} & NexxusConfig;

export type ElasticSearchEvents = NexxusDatabaseAdapterEvents & {
  something: [string];
}

/**
 * Elasticsearch-specific stats surfaced by `getStats()`. Cluster-level health
 * plus per-index doc / size info. All fields are optional except `connected`
 * because when the client isn't ready we return `{ connected: false }` and
 * skip the ES calls entirely.
 */
export type NexxusElasticsearchDbStats = NexxusDatabaseAdapterStats & {
  id: string | 'unknown';
  connected: boolean;
  clusterName?: string;
  clusterStatus?: 'green' | 'yellow' | 'red';
  numberOfNodes?: number;
  indices?: Array<{
    name: string;
    docCount: number;
    sizeBytes: number;
    health: 'green' | 'yellow' | 'red';
  }>;
};

type ESBulkRequest = {
  body: Array<BulkOperationBase | BulkOperationContainer | INexxusBaseModel>;
}

export class NexxusElasticsearchDb extends NexxusDatabaseAdapter<ElasticsearchConfig, ElasticSearchEvents, NexxusElasticsearchDbStats> {
  private client: ElasticSearch.Client;
  private lastRefreshTimes: Map<string, number> = new Map();

  /**
   * Ping cadence in the two states. Aggressive (1s) while marked
   * disconnected so a recovered ES gets picked up fast; relaxed (10s)
   * while marked connected so we're not spraying pings for no reason.
   */
  private static readonly PING_INTERVAL_CONNECTED_MS = 10_000;
  private static readonly PING_INTERVAL_DISCONNECTED_MS = 5_000;

  /** Current live-ness state. Drives the availability signal the API listens on. */
  private connected: boolean = false;
  /** Timer for the background liveness ping. Non-null between `connect()` and `disconnect()`. */
  private pingTimer: NodeJS.Timeout | null = null;
  /**
   * Set true by `disconnect()`. Guards `startPingLoop` so a stray tick
   * that arrives after shutdown can't restart the loop indirectly (via
   * markDisconnected → startPingLoop).
   */
  private stopped: boolean = false;

  protected static schemaPath: string = path.join(__dirname, '../../src/schemas/elasticsearch.schema.json');
  protected static envVars: ConfigEnvVars = [
    { name: 'DB_HOST',     location: 'host',     type: 'string' },
    { name: 'DB_PORT',     location: 'port',     type: 'int' },
    { name: 'DB_USERNAME', location: 'user',     type: 'string' },
    { name: 'DB_PASSWORD', location: 'password', type: 'string' }
  ];

  protected static cliArgs: ConfigCliArgs = [];

  constructor(services: INexxusBaseServices) {
    super(services);

    this.client = new ElasticSearch.Client({
      node: `http://${this.config.host}:${this.config.port}`,
      auth: {
        username: this.config.user,
        password: this.config.password
      }
    });
  }

  /**
   * Returns a Promise that resolves on the FIRST successful ping. Retry
   * happens inside the ping loop — matches the MQ adapter's
   * retry-until-connected contract. No fail-fast on initial
   * unreachability: the loop pings every second until ES answers, then
   * `markConnected()` fires the `'connect'` event which resolves the
   * returned Promise via the one-shot listener attached below.
   *
   * Non-connection failures from the ping (bad auth, permission errors,
   * broker returning 4xx / 5xx) are swallowed by the ping loop's error
   * filter — so those cases keep retrying indefinitely rather than fail-
   * fast at boot. Callers who need a timeout should wrap this in
   * `Promise.race`.
   */
  public connect(): Promise<void> {
    if (this.connected) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.once('connect', () => resolve());
      this.startPingLoop(NexxusElasticsearchDb.PING_INTERVAL_DISCONNECTED_MS);
    });
  }

  public disconnect(): Promise<void> {
    this.stopped = true;
    this.stopPingLoop();

    return this.client.close();
  }

  /**
   * A failed bulk or mget item, as Elasticsearch reported it. Terminal when the
   * status is 400: the document or script itself was refused, and will be on
   * every retry. Anything else — overloaded, a read-only index, a version
   * conflict that outlasted `retry_on_conflict` — may pass on a later attempt.
   */
  private static itemFailure(id: string, status: number | undefined, error: ErrorCause | undefined): NexxusDatabaseItemFailure {
    const reason = error
      ? (error.reason ? `${error.type}: ${error.reason}` : error.type)
      : `status ${status}`;

    return { id, reason, terminal: status === 400 };
  }

  /**
   * The exception for a call some of whose items failed, carrying what the call
   * reports for the others: `results` without the failed ids.
   */
  private static itemsFailed<T>(
    operation: string,
    failures: Array<NexxusDatabaseItemFailure>,
    results: NexxusDbItemResults<T>
  ): NexxusDatabaseItemsFailedException {
    for (const failure of failures) {
      results.delete(failure.id);
    }

    return new NexxusDatabaseItemsFailedException(operation, failures, results);
  }

  /**
   * Which `@elastic/elasticsearch` error types mean "ES is unreachable"
   * versus "ES answered but the request was bad". `ResponseError`
   * (bad query, missing doc, 4xx / 5xx) is intentionally excluded —
   * those are request-level failures the caller handles, not adapter-
   * level disconnects.
   */
  private static isConnectionError(err: unknown): boolean {
    return err instanceof ElasticSearch.errors.ConnectionError
      || err instanceof ElasticSearch.errors.TimeoutError
      || err instanceof ElasticSearch.errors.NoLivingConnectionsError;
  }

  /**
   * Wraps every ES-touching operation so success/failure feeds the
   * liveness state machine. On success we `markConnected` (idempotent —
   * no-op if already connected). On connection-class failure we
   * `markDisconnected` and re-throw so the caller still sees the
   * original error. Non-connection errors bypass the state machine
   * entirely and just propagate.
   */
  private async esRequestWrapper<T>(op: () => Promise<T>, label: string): Promise<T> {
    try {
      const result = await op();

      this.markConnected();

      return result;
    } catch (err) {
      if (NexxusElasticsearchDb.isConnectionError(err)) {
        NexxusElasticsearchDb.logger.warn(
          `Elasticsearch connection error in ${label}: ${(err as Error).message}`,
          NexxusDatabaseAdapter.loggerLabel,
        );
        this.markDisconnected();
      }

      return Promise.reject(err);
    }
  }

  private markConnected(): void {
    if (this.connected) {
      return;
    }

    this.connected = true;
    NexxusElasticsearchDb.logger.info('Elasticsearch is reachable', NexxusDatabaseAdapter.loggerLabel);
    this.emit('connect');
    this.startPingLoop(NexxusElasticsearchDb.PING_INTERVAL_CONNECTED_MS);
  }

  private markDisconnected(): void {
    if (!this.connected) {
      return;
    }

    this.connected = false;
    NexxusElasticsearchDb.logger.warn(
      'Elasticsearch became unreachable — requests will fail until reconnection',
      NexxusDatabaseAdapter.loggerLabel,
    );
    this.emit('disconnect');
    this.startPingLoop(NexxusElasticsearchDb.PING_INTERVAL_DISCONNECTED_MS);
  }

  /**
   * Background liveness ping. Runs every 10s while connected, every 1s
   * while disconnected (aggressive recovery detection). Restarts on
   * every state transition — `markConnected` / `markDisconnected` both
   * call this with the new interval. `unref()` on the timer so it
   * never keeps the process alive on its own.
   *
   * Fires the tick ONCE immediately (zero-delay first attempt), then
   * schedules subsequent ticks on the interval. Fires-immediately +
   * `inFlight` guard together give us "start now, don't stack" without
   * the pathological `setInterval(0)` behaviour of firing every event-
   * loop tick until state transitions.
   */
  private startPingLoop(intervalMs: number): void {
    if (this.stopped) {
      return;
    }

    this.stopPingLoop();

    let inFlight = false;

    const tick = async (): Promise<void> => {
      // Skip if the previous tick's ping is still outstanding — prevents
      // stacked requests when ES is slow or the timer fires faster than
      // the request completes.
      if (inFlight || this.stopped) {
        return;
      }

      inFlight = true;

      try {
        await this.client.ping({}, { requestTimeout: 900, maxRetries: 0 });
        this.markConnected();
      } catch (err) {
        if (NexxusElasticsearchDb.isConnectionError(err)) {
          this.markDisconnected();

          NexxusElasticsearchDb.logger.error(
            `Elasticsearch connection failure: ${(err as Error).message}`,
            NexxusDatabaseAdapter.loggerLabel
          );
        } else {
          throw err;
        }
      } finally {
        inFlight = false;
      }
    };

    void tick();
    this.pingTimer = setInterval(() => { void tick(); }, intervalMs);
    this.pingTimer.unref();
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  /**
   * Returns a bootstrapper wired with this adapter's ES client. Called by
   * the Nexxus CLI at deployment provisioning time and by the Hub API on
   * application-lifecycle events. See `NexxusElasticsearchDbBootstrapper`
   * for what ES-specific work runs at each hook.
   */
  public getBootstrapper(): NexxusElasticsearchDbBootstrapper {
    return new NexxusElasticsearchDbBootstrapper(this.client);
  }

  /**
   * Cluster health + per-nexxus-index doc/size info. Two ES round trips (one
   * cluster.health, one cat.indices) — both cheap and observability-safe to
   * poll on a short interval. If either call throws (typical when the client
   * hasn't connected or the cluster is unreachable), we return
   * `{ connected: false }` and let the caller decide what to do.
   *
   * `cat.indices` is scoped to `nxx-*` to match the existing convention in
   * `connect()` — non-nexxus indices in the same cluster don't show up in
   * the stats snapshot.
   */
  public async getStats(): Promise<NexxusElasticsearchDbStats> {
    try {
      return await this.esRequestWrapper(async () => {
        const health = await this.client.cluster.health();
        const indices = await this.client.cat.indices({
          format: 'json',
          bytes: 'b',
          index: `${NEXXUS_PREFIX_LC}-*`,
          expand_wildcards: 'open',
        });

        return {
          id: health.cluster_name,
          connected: true,
          clusterName: health.cluster_name,
          clusterStatus: health.status as 'green' | 'yellow' | 'red',
          numberOfNodes: health.number_of_nodes,
          indices: indices.map(idx => ({
            name: (idx.index as string) ?? '<unknown>',
            docCount: parseInt((idx as any)['docs.count'] ?? '0', 10),
            sizeBytes: parseInt((idx as any)['store.size'] ?? '0', 10),
            health: ((idx.health as string) ?? 'red') as 'green' | 'yellow' | 'red',
          })),
        };
      }, 'getStats');
    } catch {
      // Outer fallback preserves the existing "return {connected: false}
      // on ANY error" contract getStats has always had; the wrapper still
      // gets to update the state machine before we swallow.
      return { id: 'unknown', connected: false };
    }
  }

  public createItems(collection: Array<AnyNexxusModel>): Promise<void> {
    return this.esRequestWrapper(async () => {
      const bulkReq : ESBulkRequest = { body: [] };
      let waitForRefresh = true;

      for (const item of collection) {
        let itemData : AnyNexxusModelData;
        let index;

        if (item instanceof NexxusApplication) {
          itemData = item.getData();
          index = `${NEXXUS_PREFIX_LC}-application`;
        } else if (item instanceof NexxusSetting) {
          itemData = item.getData();
          index = `${NEXXUS_PREFIX_LC}-setting`;
        } else if (item instanceof NexxusUser) {
          itemData = item.getData();
          index = `${NEXXUS_PREFIX_LC}-app-${itemData.appId}-${itemData.type}`;
        } else if (item instanceof NexxusAclRole) {
          itemData = item.getData();
          index = `${NEXXUS_PREFIX_LC}-app-${itemData.appId}-${itemData.type}`;
        } else if (item instanceof NexxusAppModel) {
          itemData = item.getData();
          index = `${NEXXUS_PREFIX_LC}-app-${itemData.appId}-${itemData.type}`;

          // App-model writes skip wait_for (see the ES-consistency design).
          waitForRefresh = false;
        } else {
          throw new Error(`ElasticsearchDb.createItems: Unsupported model type: ${(item as NexxusBaseModel).getData().type}`);
        }

        // `create`, not `index`: a document whose id is already stored fails
        // the item instead of being replaced.
        bulkReq.body.push(
          { create: { _index: index, _id: itemData.id as string } },
          itemData
        );
      }

      NexxusElasticsearchDb.logger.debug('Executing Elasticsearch bulk create', { request: bulkReq }, NexxusDatabaseAdapter.loggerLabel);

      const dbResult = await this.client.bulk({ operations: bulkReq.body, refresh: waitForRefresh ? 'wait_for' : false });
      const failures: Array<NexxusDatabaseItemFailure> = [];

      // Bulk items come back in the order they were sent.
      collection.forEach((item, i) => {
        const result = dbResult.items[i]?.create;

        if (result?.error) {
          const failure = NexxusElasticsearchDb.itemFailure(String(item.getData().id), result.status, result.error);

          // 409: the id is already stored, which no retry changes.
          failures.push(result.status === 409 ? { ...failure, terminal: true, alreadyExists: true } : failure);

          return;
        }

        // Back-fill the adapter-assigned version onto each written AppModel.
        // Built-in models (Application, User) do not carry a version field.
        if (item instanceof NexxusAppModel && result?._version !== undefined) {
          (item.getData() as INexxusAppModel).version = result._version;
        }
      });

      if (failures.length > 0) {
        throw new NexxusDatabaseItemsFailedException('createItems', failures);
      }
    }, 'createItems');
  }

  public searchItems(options: NexxusDbSearchOptions<'application'>): Promise<NexxusApplication[]>;
  public searchItems(options: NexxusDbSearchOptions<'user'>): Promise<NexxusUser[]>;
  public searchItems(options: NexxusDbSearchOptions<'setting'>): Promise<NexxusSetting[]>;
  public searchItems(options: NexxusDbSearchOptions<'acl'>): Promise<NexxusAclRole[]>;
  public searchItems(options: NexxusDbSearchOptions<string>): Promise<NexxusAppModel[]>;

  public searchItems(options: NexxusDbSearchOptions<string>): Promise<Array<AnyNexxusModel>> {
    return this.esRequestWrapper(async () => {
      const esSearchRequest = this.buildQuery(options);

      // forceRefresh is a side effect on ES state, not part of query composition,
      // so it stays in searchItems. Only meaningful for app models — built-ins
      // always go through `wait_for` on write.
      if (!isBuiltinModel(options.type) && options.databaseSpecific?.forceRefresh === true) {
        const indexName = esSearchRequest.index as string;
        const lastRefresh = this.lastRefreshTimes.get(indexName);
        const timeSinceRefresh = lastRefresh ? Date.now() - lastRefresh : Infinity;

        // Only refresh if > 500ms since last refresh
        if (timeSinceRefresh > 500) {
          await this.client.indices.refresh({ index: indexName });

          this.lastRefreshTimes.set(indexName, Date.now());

          NexxusElasticsearchDb.logger.debug(
            `Forced refresh of index ${indexName} (last refresh was ${timeSinceRefresh}ms ago)`,
            NexxusDatabaseAdapter.loggerLabel
          );
        }
      }

      NexxusElasticsearchDb.logger.debug('Executing Elasticsearch search', { request: esSearchRequest }, NexxusDatabaseAdapter.loggerLabel);

      const searchResults = await this.client.search(esSearchRequest);

      const models: Array<AnyNexxusModel> = searchResults.hits.hits.map(res => {
        switch (options.type) {
          case 'application':
            return new NexxusApplication(res._source as INexxusApplication);

          case 'user':
            return new NexxusUser(res._source as INexxusUser);

          case 'setting':
            return new NexxusSetting(res._source as INexxusSetting);

          case 'acl':
            return new NexxusAclRole(res._source as INexxusAclRole);

          default:
            // Inject the ES-side _version into the model data before construction.
            // Only app models carry a version; built-ins above intentionally don't.
            return NexxusAppModel.fromStorage({
              ...(res._source as INexxusAppModel),
              version: res._version
            });
        }
      });

      return models;
    }, 'searchItems');
  }

  public getItems(options: NexxusDbGetOptions<'application'>): Promise<NexxusDbItemResults<NexxusApplication>>;
  public getItems(options: NexxusDbGetOptions<'user'>): Promise<NexxusDbItemResults<NexxusUser>>;
  public getItems(options: NexxusDbGetOptions<'setting'>): Promise<NexxusDbItemResults<NexxusSetting>>;
  public getItems(options: NexxusDbGetOptions<'acl'>): Promise<NexxusDbItemResults<NexxusAclRole>>;
  public getItems(options: NexxusDbGetOptions<string>): Promise<NexxusDbItemResults<NexxusAppModel>>;

  public getItems(options: NexxusDbGetOptions<string>): Promise<NexxusDbItemResults<NexxusBaseModel>> {
    return this.esRequestWrapper(async () => {
      let index : string;

      switch(options.type) {
        case 'application':
          index = `${NEXXUS_PREFIX_LC}-application`;

          break;

        case 'setting':
          index = `${NEXXUS_PREFIX_LC}-setting`;

          break;

        case 'user':
          if (!options.appId) {
            throw new Error("App ID is required for getting user models");
          }

          index = `${NEXXUS_PREFIX_LC}-app-${options.appId}-${options.type}`;

          break;

        default:
          if (!options.appId) {
            throw new Error('App ID is required for getting app-specific models');
          }

          index = `${NEXXUS_PREFIX_LC}-app-${options.appId}-${options.type}`;
      }

      // Every requested id is answered: `null` unless it's found below.
      const results: NexxusDbItemResults<NexxusBaseModel> = new Map(options.ids.map(id => [ id, null ]));
      const failures: Array<NexxusDatabaseItemFailure> = [];
      let esMgetResponse;

      try {
        esMgetResponse = await this.client.mget({
          index: index,
          ids: options.ids,
          _source: true,
          realtime: true
        });
      } catch (e: Error | unknown) {
        // 404 = the whole index doesn't exist yet, so none of its documents do —
        // a legitimate answer, not an ES-down signal. Any other error
        // propagates to the wrapper.
        if (e instanceof ElasticSearch.errors.ResponseError && e.statusCode === 404) {
          return results;
        }

        throw e;
      }

      for (const doc of esMgetResponse.docs) {
        if ('error' in doc) {
          // Same as above, reported per document.
          if (doc.error.type !== 'index_not_found_exception') {
            failures.push(NexxusElasticsearchDb.itemFailure(doc._id, undefined, doc.error));
          }

          continue;
        }

        if (!doc.found) {
          continue;
        }

        switch(options.type) {
          case 'application':
            results.set(doc._id, new NexxusApplication(doc._source as INexxusApplication));

            break;

          case 'user':
            results.set(doc._id, new NexxusUser(doc._source as INexxusUser));

            break;

          case 'setting':
            results.set(doc._id, new NexxusSetting(doc._source as INexxusSetting));

            break;

          case 'acl':
            results.set(doc._id, new NexxusAclRole(doc._source as INexxusAclRole));

            break;

          default:
            // Inject the ES-side _version into the model data before construction.
            results.set(doc._id, NexxusAppModel.fromStorage({
              ...(doc._source as INexxusAppModel),
              version: doc._version
            }));
        }
      }

      if (failures.length > 0) {
        throw NexxusElasticsearchDb.itemsFailed('getItems', failures, results);
      }

      return results;
    }, 'getItems');
  }

  public updateItems(
    collection: Array<NexxusJsonPatch>,
    options?: NexxusDbUpdateOptions
  ): Promise<NexxusDbItemResults<Partial<AnyNexxusModelData>>> {
    return this.esRequestWrapper(async () => {
      const bulkBody: Array<BulkOperationContainer | BulkUpdateAction> = [];
      const collectedModelFields = new Set<string>();
      let waitForRefresh = true;

      // App-model writes skip wait_for (see the ES-consistency design); built-in
      // config updates keep it so their reads are immediately consistent.
      if (!isBuiltinModel(collection[0].get().metadata.type)) {
        waitForRefresh = false;
      }

      // Group all patches targeting the same doc into a single bulk update with one
      // merged painless script. ES bumps `_version` exactly once per `update` action,
      // so emitting separate actions for (e.g.) the field patch and the implicit
      // `updatedAt` patch would double-bump and create phantom gaps on the client.
      type DocBucket = {
        index: string;
        id: string;
        scriptLines: Array<string>;
        scriptParams: Record<string, any>;
        paramCount: number;
      };
      const docBuckets: Map<string, DocBucket> = new Map();

      for (const patch of collection) {
        const patchData = patch.get();
        let index = `${NEXXUS_PREFIX_LC}-`;

        if (patchData.metadata.type === 'application' || patchData.metadata.type === 'setting') {
          index += patchData.metadata.type;
        } else {
          if (!patchData.metadata.appId) {
            throw new Error('App ID is required for updating user or app-specific models');
          }

          index += `app-${patchData.metadata.appId}-${patchData.metadata.type}`;
        }

        const docKey = `${index}|${patchData.metadata.id}`;
        let bucket = docBuckets.get(docKey);

        if (!bucket) {
          bucket = { index, id: patchData.metadata.id, scriptLines: [], scriptParams: {}, paramCount: 0 };
          docBuckets.set(docKey, bucket);
        }

        for (let idx = 0; idx < patchData.path.length; idx++) {
          const path = patchData.path[idx];
          const fieldType = patchData.metadata.pathFieldTypes![idx];
          const paramName = `value${bucket.paramCount}`;
          let scriptLine: string | undefined;

          switch (patchData.op) {
            case 'replace':
              scriptLine = `ctx._source.${path} = params.${paramName}`;

              break;

            case 'append':
              if (fieldType === 'array') {
                scriptLine = `if (ctx._source.${path} == null) { ctx._source.${path} = []; } ctx._source.${path}.add(params.${paramName})`;
              } else if (fieldType === 'string') {
                scriptLine = `if (ctx._source.${path} == null) { ctx._source.${path} = ''; } ctx._source.${path} += params.${paramName}`;
              } else {
                NexxusElasticsearchDb.logger.warn(`Append operation not supported for field type: ${fieldType}`, NexxusDatabaseAdapter.loggerLabel);
              }

              break;

            case 'prepend':
              if (fieldType === 'array') {
                scriptLine = `if (ctx._source.${path} == null) { ctx._source.${path} = []; } ctx._source.${path}.add(0, params.${paramName})`;
              } else if (fieldType === 'string') {
                scriptLine = `if (ctx._source.${path} == null) { ctx._source.${path} = ''; } ctx._source.${path} = params.${paramName} + ctx._source.${path}`;
              } else {
                NexxusElasticsearchDb.logger.warn(`Prepend operation not supported for field type: ${fieldType}`, NexxusDatabaseAdapter.loggerLabel);
              }

              break;

            case 'incr':
              if (fieldType === 'int' || fieldType === 'float' || fieldType === 'date') {
                scriptLine = `if (ctx._source.${path} == null) { ctx._source.${path} = 0; } ctx._source.${path} += params.${paramName}`;
              } else {
                NexxusElasticsearchDb.logger.warn(`Incr operation not supported for field type: ${fieldType}`, NexxusDatabaseAdapter.loggerLabel);
              }

              break;

            case 'decr':
              if (fieldType === 'int' || fieldType === 'float' || fieldType === 'date') {
                scriptLine = `if (ctx._source.${path} == null) { ctx._source.${path} = 0; } ctx._source.${path} -= params.${paramName}`;
              } else {
                NexxusElasticsearchDb.logger.warn(`Decr operation not supported for field type: ${fieldType}`, NexxusDatabaseAdapter.loggerLabel);
              }

              break;

            case 'remove':
              // Unbraced `if`s, because painless refuses the `;` that joins the
              // lines when it follows a block. A field that isn't there, or an
              // index past the end, removes nothing; `==` compares numbers by
              // value, so a stored `2.0` is removed by `2`.
              if (fieldType === 'array') {
                scriptLine = 'i' in (patchData.value[idx] as NexxusJsonPatchRemoveValue)
                  ? `if (ctx._source.${path} != null && params.${paramName}.i < ctx._source.${path}.size()) ctx._source.${path}.remove((int) params.${paramName}.i)`
                  : `if (ctx._source.${path} != null) ctx._source.${path}.removeIf(item -> item == params.${paramName}.v)`;
              } else {
                NexxusElasticsearchDb.logger.warn(`Remove operation not supported for field type: ${fieldType}`, NexxusDatabaseAdapter.loggerLabel);
              }

              break;
            default:
              NexxusElasticsearchDb.logger.warn(`Unsupported JSON Patch operation: ${patchData.op}`, NexxusDatabaseAdapter.loggerLabel);

              break;
          }

          if (scriptLine === undefined) {
            continue;
          }

          bucket.scriptLines.push(scriptLine);
          bucket.scriptParams[paramName] = patchData.value[idx];
          bucket.paramCount++;
          collectedModelFields.add(path);
        }
      }

      // Every patched document is answered: `null` unless it's updated below.
      const results: NexxusDbItemResults<Partial<AnyNexxusModelData>> = new Map(
        [ ...docBuckets.values() ].map(bucket => [ bucket.id, null ])
      );
      const failures: Array<NexxusDatabaseItemFailure> = [];
      /** The document id of each update action, in the order sent — bulk results come back in it. */
      const sentIds: Array<string> = [];

      // One update action per doc — single merged script, single `_version` bump.
      for (const bucket of docBuckets.values()) {
        if (bucket.scriptLines.length === 0) {
          // Nothing in the patches could be expressed, and nothing ever will be.
          // The other documents are still updated.
          failures.push({ id: bucket.id, reason: 'no supported operation to apply', terminal: true });

          continue;
        }

        bulkBody.push(
          { update: { _index: bucket.index, _id: bucket.id, retry_on_conflict: 3 } },
          {
            script: {
              source: bucket.scriptLines.join(';\n'),
              lang: 'painless',
              params: bucket.scriptParams
            }
          }
        );
        sentIds.push(bucket.id);
      }

      if (bulkBody.length === 0) {
        if (failures.length > 0) {
          throw NexxusElasticsearchDb.itemsFailed('updateItems', failures, results);
        }

        NexxusElasticsearchDb.logger.warn('No items to update in Elasticsearch database', NexxusDatabaseAdapter.loggerLabel);

        return results;
      }

      NexxusElasticsearchDb.logger.debug('Executing bulk update in Elasticsearch', { bulkBody }, NexxusDatabaseAdapter.loggerLabel);

      const returnFields = options?.returnFields ? collectedModelFields.union(options.returnFields) : collectedModelFields;
      const result = await this.client.bulk({
        operations: bulkBody,
        _source: Array.from(returnFields),
        refresh: waitForRefresh ? 'wait_for' : false
      });

      NexxusElasticsearchDb.logger.debug('Bulk update result', { result }, NexxusDatabaseAdapter.loggerLabel);

      result.items.forEach((item, i) => {
        const id = sentIds[i]!;
        const update = item.update;

        if (update && update.status >= 200 && update.status < 300) {
          results.set(id, {
            id,
            ...(update.get?._source),
            // Adapter-assigned post-write version. Meaningful only for app models;
            // for built-in updates the field is technically populated too but
            // ignored downstream (built-ins don't participate in version-based sync).
            version: update._version
          } as Partial<AnyNexxusModelData>);
        } else if (update?.status !== 404) {
          // A 404 — the document, or its whole index, doesn't exist — leaves it `null`.
          failures.push(NexxusElasticsearchDb.itemFailure(id, update?.status, update?.error));
        }
      });

      if (failures.length > 0) {
        throw NexxusElasticsearchDb.itemsFailed('updateItems', failures, results);
      }

      return results;
    }, 'updateItems');
  }

  public deleteItems(
    collection: Array<NexxusBaseModel>,
    options?: NexxusDbDeleteOptions
  ): Promise<NexxusDbItemResults<Partial<AnyNexxusModelData>>> {
    return this.esRequestWrapper(async () => {
      const targets: Array<{ _index: string; _id: string }> = [];

      for (const item of collection) {
        let index;
        let itemData;

        if (item instanceof NexxusApplication) {
          itemData = item.getData();
          index = `${NEXXUS_PREFIX_LC}-application`;
        } else if (item instanceof NexxusSetting) {
          itemData = item.getData();
          index = `${NEXXUS_PREFIX_LC}-setting`;
        } else if (item instanceof NexxusUser) {
          itemData = item.getData();
          index = `${NEXXUS_PREFIX_LC}-app-${itemData.appId}-user`;
        } else {
          itemData = (item as NexxusAppModel).getData();
          index = `${NEXXUS_PREFIX_LC}-app-${itemData.appId}-${itemData.type}`;
        }

        targets.push({ _index: index, _id: itemData.id as string });
      }

      // Every requested id is answered: `null` unless it's deleted below.
      const results: NexxusDbItemResults<Partial<AnyNexxusModelData>> = new Map(targets.map(t => [ t._id, null ]));
      const failures: Array<NexxusDatabaseItemFailure> = [];
      const beforeDelete: Map<string, Record<string, unknown>> = new Map();

      // Elasticsearch can't return a document it deletes, so the fields asked
      // for are read first — only when they are asked for.
      if (options?.returnFields && options.returnFields.size > 0) {
        const read = await this.client.mget({ docs: targets, _source: Array.from(options.returnFields) });

        for (const doc of read.docs) {
          if ('error' in doc) {
            // The model's index not existing yet means the document doesn't either.
            if (doc.error.type !== 'index_not_found_exception') {
              failures.push(NexxusElasticsearchDb.itemFailure(doc._id, undefined, doc.error));
            }
          } else if (doc.found) {
            beforeDelete.set(doc._id, (doc._source ?? {}) as Record<string, unknown>);
          }
        }
      }

      // An item whose fields asked for can't be returned isn't deleted; the
      // others are.
      const unreadable = new Set(failures.map(failure => failure.id));
      const toDelete = targets.filter(target => !unreadable.has(target._id));

      if (toDelete.length > 0) {
        const operations: Array<BulkOperationContainer> = toDelete.map(target => ({ delete: target }));
        const deleted = await this.client.bulk({ operations });

        // Bulk items come back in the order they were sent. Whether a document
        // existed is decided here, by the delete — not by the read above.
        deleted.items.forEach((item, i) => {
          const id = toDelete[i]!._id;
          const result = item.delete;

          if (result && result.status >= 200 && result.status < 300) {
            results.set(id, { id, ...beforeDelete.get(id) } as Partial<AnyNexxusModelData>);
          } else if (result?.status !== 404) {
            // A 404 — already gone, or its whole index never existed — leaves it `null`.
            failures.push(NexxusElasticsearchDb.itemFailure(id, result?.status, result?.error));
          }
        });
      }

      if (failures.length > 0) {
        throw NexxusElasticsearchDb.itemsFailed('deleteItems', failures, results);
      }

      return results;
    }, 'deleteItems');
  }

  public countItems(options: NexxusDbCountOptions): Promise<number> {
    return this.esRequestWrapper(async () => {
      const esSearchRequest = this.buildQuery(options);

      NexxusElasticsearchDb.logger.debug('Executing Elasticsearch count', { request: esSearchRequest }, NexxusDatabaseAdapter.loggerLabel);

      const countResult = await this.client.count({
        index: esSearchRequest.index,
        query: esSearchRequest.query
      });

      return countResult.count;
    }, 'countItems');
  }

  protected buildQuery(options: NexxusDbSearchOptions<string>): ElasticSearch.estypes.SearchRequest {
    let index = NEXXUS_PREFIX_LC;

    switch (options.type) {
      case 'application': {
        index += `-${options.type}`;

        break;
      }

      case 'setting': {
        index += `-${options.type}`;

        break;
      }

      case 'user': {
        if (!options.appId) {
          throw new Error("App ID is required for searching user models");
        }

        index += `-app-${options.appId}-${options.type}`;

        break;
      }

      default: {
        if (!options.appId) {
          throw new Error("App ID is required for searching app-specific models");
        }

        index += `-app-${options.appId}-${options.type}`;
      }
    }

    return {
      index,
      from: options.offset ?? 0,
      size: options.limit ?? 100,
      query: this.buildFilterQuery(options.filter),
      sort: options.sort
        ? { [options.sort.field]: { order: options.sort.order } }
        : { updatedAt: { order: 'desc' } },
      // A hit carries `_version` only when the search asks for it. App models
      // return it as `version` (see `searchItems`); built-ins have none.
      version: !isBuiltinModel(options.type)
    };
  }

  private buildFilterQuery(filter?: NexxusFilterQuery): QueryDslQueryContainer {
    if (filter === undefined) {
      return { match_all: {} };
    }

    const root: QueryDslQueryContainer = { bool: { must: [] } };
    const stack: Array<{ depth: number; boolQuery: any; operator: NexxusLogicalOperator }> = [];

    let currentBool = root.bool as QueryDslBoolQuery;
    let currentOperator: NexxusLogicalOperator = '$and'; // Root is always AND

    for (const node of filter) {
      // Handle depth changes (pop stack when going back up)
      while (stack.length > 0 && stack[stack.length - 1].depth >= node.depth) {
        stack.pop();
      }

      // Update current context from stack
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];

        currentBool = parent.boolQuery;
        currentOperator = parent.operator;
      } else {
        currentBool = root.bool as QueryDslBoolQuery;
        currentOperator = '$and';
      }

      if (node.type === 'logical') {
        // Create new bool query for logical operator
        const newBool : QueryDslQueryContainer = { bool: {} };

        if (node.operator === '$or') {
          newBool!.bool!.should = [];
          newBool!.bool!.minimum_should_match = 1;
        } else {
          newBool!.bool!.must = [];
        }

        // Add to current parent
        if (currentOperator === '$or') {
          (currentBool!.should as QueryDslQueryContainer[]).push(newBool);
        } else {
          (currentBool!.must as QueryDslQueryContainer[]).push(newBool);
        }

        // Push to stack
        stack.push({ depth: node.depth, boolQuery: newBool.bool, operator: node.operator });

      } else if (node.type === 'field') {
        // Build field query
        let fieldQuery: any;

        switch (node.operator) {
          case 'eq':
            fieldQuery = { term: { [node.field]: node.value } };

            break;

          case 'in':
            fieldQuery = { terms: { [node.field]: node.value } };

            break;

          case 'ne':
            fieldQuery = { bool: { must_not: { term: { [node.field]: node.value } } } };

            break;

          default:
            // Range operators (gte, lte, gt, lt).
            fieldQuery = { range: { [node.field]: { [node.operator]: node.value } } };

            break;
        }

        // Add to current bool based on parent operator
        if (currentOperator === '$or') {
          if (!currentBool.should) {
            currentBool.should = [];
          }

          (currentBool!.should as QueryDslQueryContainer[]).push(fieldQuery);
        } else {
          if (!currentBool.must) {
            currentBool.must = [];
          }

          (currentBool!.must as QueryDslQueryContainer[]).push(fieldQuery);
        }
      }
    }

    NexxusDatabaseAdapter.logger.debug('Built Elasticsearch query', { query: root }, NexxusDatabaseAdapter.loggerLabel);

    return root;
  }
}
