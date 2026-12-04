import {
  INexxusBaseModel,
  MODEL_REGISTRY
} from './BaseModel';
import { NexxusBuiltinModel } from './BaseModel';
import {
  NexxusFieldDef,
  NexxusModelDef
} from '../common/ModelTypes';
import { InferModel } from '../common/InferModel';
import {
  NEXXUS_BUILTIN_MODEL_SCHEMAS,
  NEXXUS_RESERVED_FIELD_NAMES,
  NEXXUS_UNIVERSAL_FIELDS,
  isAppScopedBuiltinModel
} from '../common/BuiltinSchemas';
import {
  NexxusUserDetailSchema,
  isReservedUserDetailField,
  NEXXUS_USER_DETAIL_RESERVED_PREFIX
} from './User';
import { DEFAULT_ACL_ROLE_ID } from './AclRole';
import { UnknownModelTypeException } from '../lib/Exceptions';

import type { NexxusAclManager } from '../lib/Acl';

import * as Dot from 'dot-prop';

/**
 * Per-app-model definition. Wraps the field defs with per-model flags:
 *   - `subscribable` (default true): whether the subscribe route accepts
 *     this model. `false` = traditional-DB shape — search works, all
 *     fields are treated as filterable, subscribe/unsubscribe 400.
 *   - `transient` (default false): create-only and never stored. `true` =
 *     the update, delete, get, search and count routes 400, and a
 *     subscription gets no first page. Meant for notification-shaped models
 *     where records are produced once and consumed via subscribe.
 *
 * The combination `subscribable: false && transient: true` is invalid —
 * a model that's create-only and can't be subscribed to has no useful
 * shape (the caller can't be notified of new records and can't mutate
 * existing ones). Rejected at construction.
 */
export interface NexxusApplicationModelDef {
  fields: NexxusModelDef;
  subscribable?: boolean;
  transient?: boolean;
}

export interface NexxusApplicationSchema {
  [modelName: string]: NexxusApplicationModelDef;
}

export interface NexxusUserTypeConfig {
  private?: boolean; // if true users can only be created through the nexxus hub API; defaults to false if not specified
  /**
   * ACL role names granted to users of this type. Each name must resolve to a
   * role loaded for the app (a persisted `acl` document or the framework
   * default). When the application declares no user types, the constructor
   * adds a `default` type with the framework default role.
   */
  roles?: string[];
  /**
   * The `details` fields a user of this type shows on their public profile:
   * top-level fields this type's `auth.userDetailSchema` entry declares. None
   * when absent.
   */
  public?: string[];
}

/**
 * Per-application auth configuration. Lives on the Application document so
 * that each tenant carries its own per-strategy settings and user-shape
 * declarations. The signing key is NOT here — it lives at the application
 * level (`signingSecret`), because apps with no auth still sign tokens.
 *
 * `strategies` is a map keyed by strategy name (must be a subset of the
 * deployment's `api.auth.availableStrategies`). Each value's shape is
 * whatever the strategy's own JSON Schema defines — validated by the
 * corresponding `NexxusAuthStrategy` subclass at instantiation time.
 *
 * `userTypes` and `userDetailSchema` are per-user-type config maps that
 * only make sense in the presence of auth (no auth, no users). They live
 * under `auth` to express that dependency in the type.
 */
export interface NexxusApplicationAuthConfig {
  strategies: Record<string, unknown>;
  /**
   * Per-user-type config, keyed by user type name. Missing or empty, the
   * `NexxusApplication` constructor sets it to a `default` type with the
   * framework default role. Declared user types are kept as declared, with
   * nothing added.
   */
  userTypes?: { [userType: string]: NexxusUserTypeConfig };
  /**
   * Per-user-type schema for the User `details` field. Required at
   * construction time when auth is enabled — the constructor throws if
   * absent — but may be an empty per-type map (`{}`) when the deployment
   * stores no extra user details.
   */
  userDetailSchema?: { [userType: string]: NexxusUserDetailSchema };
  /**
   * Deployment-wide ACL switch for this app. Defaults to false in the
   * constructor. When false, the field cache is never populated and ACL
   * checks are skipped — a guard so apps that don't use ACLs pay nothing.
   */
  acl?: boolean
}

/**
 * Per-application session policy: how long the two tokens a session is made of
 * stay valid, in seconds. Application-level rather than under `auth`, for the
 * same reason as `signingSecret` — an application without authentication still
 * issues sessions. The constructor resolves both defaults.
 */
export interface NexxusApplicationSessionConfig {
  /** Access-token (JWT) lifetime. 600–7200; defaults to 3600. */
  jwtExpiresIn?: number;
  /**
   * Refresh-token lifetime. ABSOLUTE: fixed when a session starts and never
   * extended by rotation. 86400–31536000 (1 to 365 days); defaults to 30 days.
   */
  refreshTokenExpiresIn?: number;
}

/**
 * Per-application connection policy. The constructor resolves the default.
 */
export interface NexxusApplicationConnectionsConfig {
  /**
   * How many connections a device can hold open at once on volatile
   * transports, such as websockets: one per socket. 1–100; defaults to 20.
   * Registering one more evicts the oldest.
   */
  maxPerDevice?: number;
}

/**
 * Per-application rate limiting of API requests. A field left out takes the
 * API deployment's value, so the constructor fills in no defaults.
 */
export interface NexxusApplicationRateLimitConfig {
  /** Whether the API limits this application's requests. */
  enabled?: boolean;
  /** Multiplies the base limit of every limited route. 1–100. */
  factor?: number;
}

export type INexxusApplication =
  & INexxusBaseModel<'application'>
  & InferModel<typeof NEXXUS_BUILTIN_MODEL_SCHEMAS.application>
  & {
    schema: NexxusApplicationSchema;
    auth?: NexxusApplicationAuthConfig;
    session?: NexxusApplicationSessionConfig;
    connections?: NexxusApplicationConnectionsConfig;
    rateLimit?: NexxusApplicationRateLimitConfig;
    //defaults to 10 inside the class constructor
    defaultLimit?: number
    //defaults to 100 inside the class constructor. TODO: make this configurable in the Consumer config
    maxLimit?: number
  };

export class NexxusApplication extends NexxusBuiltinModel<INexxusApplication> {
  /** Access-token lifetime when the application declares none: one hour. */
  private static readonly DEFAULT_JWT_EXPIRES_IN = 60 * 60;

  /** Refresh-token lifetime when the application declares none: 30 days. */
  private static readonly DEFAULT_REFRESH_TOKEN_EXPIRES_IN = 30 * 24 * 60 * 60;

  /** How many connections a device can hold open at once when the application declares no cap. */
  private static readonly DEFAULT_MAX_CONNECTIONS_PER_DEVICE = 20;

  /** Smallest `rateLimit.factor` an application can set. */
  private static readonly MIN_RATE_LIMIT_FACTOR = 1;

  /** Largest `rateLimit.factor` an application can set. */
  private static readonly MAX_RATE_LIMIT_FACTOR = 100;

  /**
   * ACL role managers for this app, keyed by role name. Populated at boot by
   * the API/worker after construction (roles are separate `acl` documents,
   * not part of the Application document). Empty until `setRoleManagers` runs.
   */
  private roleManagers: Map<string, NexxusAclManager> = new Map();

  constructor(data: INexxusApplication) {
    super({ ...data, type: MODEL_REGISTRY.application });

    if (Object.keys(data.schema).length === 0) {
      throw new Error('Application schema cannot be empty');
    }

    // Validate each per-model entry: `fields` presence + shape, per-model
    // flags, reserved-name check on declared fields, and the invalid flag
    // combo (subscribable=false + transient=true).
    for (const [modelName, modelDef] of Object.entries(data.schema)) {
      // App schemas may not redeclare an app-scoped built-in model name
      // (`user`, `acl`) — those names map to framework-managed per-app
      // indices (`nxx-app-{appId}-user` / `-acl`) and would collide.
      if (isAppScopedBuiltinModel(modelName)) {
        throw new Error(
          `Application schema: model "${modelName}" uses a reserved app-scoped built-in ` +
          `name and cannot be declared by an application`
        );
      }

      if (!modelDef || typeof modelDef !== 'object') {
        throw new Error(`Application schema: model "${modelName}" must be an object`);
      }

      if (!modelDef.fields || typeof modelDef.fields !== 'object') {
        throw new Error(`Application schema: model "${modelName}" must have a "fields" object`);
      }

      if (modelDef.subscribable !== undefined && typeof modelDef.subscribable !== 'boolean') {
        throw new Error(`Application schema: model "${modelName}" "subscribable" must be a boolean if provided`);
      }

      if (modelDef.transient !== undefined && typeof modelDef.transient !== 'boolean') {
        throw new Error(`Application schema: model "${modelName}" "transient" must be a boolean if provided`);
      }

      if (modelDef.subscribable === false && modelDef.transient === true) {
        throw new Error(
          `Application schema: model "${modelName}" cannot be both non-subscribable and transient — ` +
          `a create-only model that clients also can't subscribe to has no observable shape`
        );
      }

      modelDef.subscribable = modelDef.subscribable ?? true;
      modelDef.transient = modelDef.transient ?? false;

      // Reject any app-model schema that declares a field with a Nexxus-reserved
      // name. These names are managed by the system (id/createdAt/updatedAt by
      // BaseModel, type/appId/userId by the API/Worker, version by the database
      // adapter) and cannot be redefined by app developers.
      for (const fieldName of Object.keys(modelDef.fields)) {
        if (NEXXUS_RESERVED_FIELD_NAMES.has(fieldName)) {
          throw new Error(
            `Application schema: model "${modelName}" declares a field "${fieldName}", ` +
            `which is a Nexxus-reserved name. Reserved: ${[...NEXXUS_RESERVED_FIELD_NAMES].join(', ')}.`
          );
        }
      }

      NexxusApplication.assertEnums(modelDef.fields, `Application schema: model "${modelName}"`);
    }

    if (data.description !== undefined && typeof data.description !== 'string') {
      throw new Error('Application "description" must be a string if provided');
    }

    if (data.name === undefined || typeof data.name !== 'string') {
      throw new Error('Application "name" is required and must be a string');
    }

    // Required for EVERY application, not just those with auth: device tokens
    // are signed with it, and those exist whether or not the app has users.
    if (typeof data.signingSecret !== 'string' || data.signingSecret.length === 0) {
      throw new Error('Application "signingSecret" is required and must be a non-empty string');
    }

    if (data.defaultLimit !== undefined && (typeof data.defaultLimit !== 'number' || data.defaultLimit < 10)) {
      throw new Error('Application "defaultLimit" must be a greater than or equal to 10 if provided');
    }

    // Assign resolved defaults onto `this.data` — `super()` already shallow-copied
    // `data` into `this.data`, so mutating `data` here would not persist to the
    // stored model (unlike the nested `schema` flags, which share a reference).
    this.data.defaultLimit = data.defaultLimit ?? 10;

    if (data.maxLimit !== undefined && (typeof data.maxLimit !== 'number' || data.maxLimit <= 0 || data.maxLimit < this.data.defaultLimit!)) {
      throw new Error('Application "maxLimit" must be a positive number if provided and must be greater than or equal to "defaultLimit"');
    }

    this.data.maxLimit = data.maxLimit ?? 100;

    if (data.session !== undefined && (typeof data.session !== 'object' || data.session === null)) {
      throw new Error('Application "session" must be an object if provided');
    }

    const jwtExpiresIn = data.session?.jwtExpiresIn ?? NexxusApplication.DEFAULT_JWT_EXPIRES_IN;
    const refreshTokenExpiresIn = data.session?.refreshTokenExpiresIn ?? NexxusApplication.DEFAULT_REFRESH_TOKEN_EXPIRES_IN;

    // Ten minutes to two hours: the access token can't be revoked, so its
    // lifetime is the longest a leaked one stays usable.
    NexxusApplication.assertWholeNumber('session.jwtExpiresIn', jwtExpiresIn, 600, 7200, 'seconds');
    // At least a day, so a refresh token always outlives the access token it
    // renews; at most a year, as a sanity cap.
    NexxusApplication.assertWholeNumber('session.refreshTokenExpiresIn', refreshTokenExpiresIn, 86400, 31536000, 'seconds');

    this.data.session = { jwtExpiresIn, refreshTokenExpiresIn };

    if (data.connections !== undefined && (typeof data.connections !== 'object' || data.connections === null)) {
      throw new Error('Application "connections" must be an object if provided');
    }

    const maxPerDevice = data.connections?.maxPerDevice ?? NexxusApplication.DEFAULT_MAX_CONNECTIONS_PER_DEVICE;

    NexxusApplication.assertWholeNumber('connections.maxPerDevice', maxPerDevice, 1, 100);

    this.data.connections = { maxPerDevice };

    if (data.rateLimit !== undefined) {
      if (typeof data.rateLimit !== 'object' || data.rateLimit === null) {
        throw new Error('Application "rateLimit" must be an object if provided');
      }

      const { enabled, factor } = data.rateLimit;

      if (enabled !== undefined && typeof enabled !== 'boolean') {
        throw new Error('Application "rateLimit.enabled" must be a boolean if provided');
      }

      if (factor !== undefined) {
        NexxusApplication.assertNumber(
          'rateLimit.factor', factor, NexxusApplication.MIN_RATE_LIMIT_FACTOR, NexxusApplication.MAX_RATE_LIMIT_FACTOR
        );
      }

      // No defaults: a field left out takes the API deployment's value.
      this.data.rateLimit = { enabled, factor };
    }

    if (data.auth) {
      // Per-app auth block. Per-strategy config shapes are NOT validated here —
      // each strategy's own JSON Schema handles that when the strategy is
      // instantiated by the API at init time. Here we only enforce that the
      // block itself is coherent: at least one declared strategy and a
      // user-detail schema map (possibly empty). The signing key is validated
      // above — it belongs to the application, not to this block.
      if (typeof data.auth !== 'object') {
        throw new Error('Application "auth" must be an object when provided');
      }

      if (
        !data.auth.strategies
        || typeof data.auth.strategies !== 'object'
        || Object.keys(data.auth.strategies).length === 0
      ) {
        throw new Error('Application "auth.strategies" must be a non-empty object when auth is enabled, ');
      }

      if (!data.auth.userDetailSchema || typeof data.auth.userDetailSchema !== 'object') {
        throw new Error('Application "auth.userDetailSchema" must be provided when auth is enabled');
      }

      // A developer-declared `$` field would be overwritten by the auth-strategy
      // merge in `getUserDetailSchema` and, worse, would be writable through
      // `PUT /user` — which is precisely what the reserved prefix prevents.
      for (const [ userType, detailSchema ] of Object.entries(data.auth.userDetailSchema)) {
        const reserved = Object.keys(detailSchema ?? {}).filter(isReservedUserDetailField);

        if (reserved.length > 0) {
          throw new Error(
            `Application "auth.userDetailSchema.${userType}" declares reserved field(s) "${reserved.join('", "')}" — `
            + `the "${NEXXUS_USER_DETAIL_RESERVED_PREFIX}" prefix is reserved by Nexxus`
          );
        }

        NexxusApplication.assertEnums(detailSchema ?? {}, `Application "auth.userDetailSchema.${userType}"`);
      }

      if (data.auth.userTypes !== undefined && typeof data.auth.userTypes !== 'object') {
        throw new Error('Application "auth.userTypes" must be an object when provided');
      }

      for (const [ userType, config ] of Object.entries(data.auth.userTypes ?? {})) {
        const detailSchema = Object.hasOwn(data.auth.userDetailSchema, userType) ? data.auth.userDetailSchema[userType] : undefined;

        NexxusApplication.assertPublicFields(userType, config?.public, detailSchema);
      }

      if (data.auth.acl !== undefined && typeof data.auth.acl !== 'boolean') {
        throw new Error('Application "auth.acl" must be a boolean if provided');
      }

      data.auth.acl = data.auth.acl ?? false;

      // An application that declares no user types gets `default`, with the
      // framework default role. Declared ones are kept as they are. Fresh
      // object, so the caller's `data.auth` isn't mutated.
      if (Object.keys(data.auth.userTypes ?? {}).length === 0) {
        this.data.auth = { ...data.auth, userTypes: { default: { roles: [ DEFAULT_ACL_ROLE_ID ] } } };
      }
    }

    //TODO: actually use json schema validation for schema structure
  }

  public getSchema(): NexxusApplicationSchema {
    return this.data.schema;
  }

  /**
   * Key this application signs and verifies its own tokens with — user tokens
   * where the app has auth, device tokens either way.
   *
   * Guaranteed present: the constructor rejects an application without one, so
   * callers don't have to handle a missing key.
   */
  public getSigningSecret(): string {
    return this.data.signingSecret;
  }

  /** Access-token (JWT) lifetime in seconds. Always set: the constructor resolves the default. */
  public getJwtExpiresIn(): number {
    return this.data.session!.jwtExpiresIn!;
  }

  /**
   * Refresh-token lifetime in seconds — absolute, never extended by rotation.
   * Always set: the constructor resolves the default.
   */
  public getRefreshTokenExpiresIn(): number {
    return this.data.session!.refreshTokenExpiresIn!;
  }

  /**
   * How many connections a device can hold open at once on volatile
   * transports. Always set: the constructor resolves the default.
   */
  public getMaxConnectionsPerDevice(): number {
    return this.data.connections!.maxPerDevice!;
  }

  /**
   * This application's own rate-limit settings. A field it left out is
   * undefined here and takes the API deployment's value.
   */
  public getRateLimit(): Readonly<NexxusApplicationRateLimitConfig> {
    return this.data.rateLimit ?? {};
  }

  /** Throws unless `value` is a whole number from `min` to `max`; `unit`, if given, names what it counts. */
  private static assertWholeNumber(field: string, value: unknown, min: number, max: number, unit?: string): void {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`Application "${field}" must be a whole number${unit ? ` of ${unit}` : ''} between ${min} and ${max}`);
    }
  }

  /** Throws unless `value` is a number from `min` to `max`, fractions included. */
  private static assertNumber(field: string, value: unknown, min: number, max: number): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      throw new Error(`Application "${field}" must be a number between ${min} and ${max}`);
    }
  }

  /**
   * Throws unless a user type's `public` list, when it has one, holds strings
   * naming top-level fields its detail schema declares. That leaves out nested
   * paths, and the reserved `$` fields, which no detail schema declares.
   */
  private static assertPublicFields(userType: string, fields: unknown, detailSchema: NexxusUserDetailSchema | undefined): void {
    if (fields === undefined) {
      return;
    }

    if (!Array.isArray(fields) || fields.some(field => typeof field !== 'string')) {
      throw new Error(`Application "auth.userTypes.${userType}.public" must be an array of strings`);
    }

    const undeclared = fields.filter(field => !Object.hasOwn(detailSchema ?? {}, field));

    if (undeclared.length > 0) {
      throw new Error(
        `Application "auth.userTypes.${userType}.public" names field(s) "${undeclared.join('", "')}" `
        + `that "auth.userDetailSchema.${userType}" doesn't declare`
      );
    }
  }

  /**
   * Throws unless each `enum` among `fields`, at any depth, is on a string field
   * and is a non-empty array of strings. `owner` starts the message: what the
   * fields belong to. An `enum` of `null` counts as none.
   */
  private static assertEnums(fields: Record<string, NexxusFieldDef>, owner: string, prefix: string = ''): void {
    for (const [ name, def ] of Object.entries(fields)) {
      if (!def || typeof def !== 'object') {
        continue;
      }

      const path = `${prefix}${name}`;
      // Read loosely: this checks runtime config, whose shape the types can't promise.
      const { type, enum: values, properties } = def as { type?: unknown, enum?: unknown, properties?: unknown };

      if (values !== undefined && values !== null) {
        if (type !== 'string') {
          throw new Error(`${owner} field "${path}" has an "enum", which only a string field can have`);
        }

        if (!Array.isArray(values) || values.length === 0 || values.some(value => typeof value !== 'string')) {
          throw new Error(`${owner} field "${path}" has an "enum" that isn't a non-empty array of strings`);
        }
      }

      // An object's fields, or the fields of an array's object elements.
      if (properties && typeof properties === 'object') {
        NexxusApplication.assertEnums(properties as Record<string, NexxusFieldDef>, owner, `${path}.`);
      }
    }
  }

  /**
   * Detail fields contributed by this app's auth strategies, keyed by their
   * `$auth_<name>` namespace. Populated by whoever instantiates the strategies
   * (the API, at boot) — core can't know the strategy classes, so this is the
   * same hand-it-in shape `setRoleManagers` uses for ACL.
   */
  private authDetailSchema: NexxusUserDetailSchema = {};

  /**
   * Declare the auth strategies' own detail fields. Called once per app after
   * its strategies are instantiated; calling it again replaces the set, so an
   * app whose strategies change at runtime just re-registers.
   */
  public setAuthDetailSchema(schema: NexxusUserDetailSchema): void {
    this.authDetailSchema = schema;
  }

  /**
   * The detail schema for a user type: what the developer declared, plus the
   * `$auth_*` namespaces the enabled auth strategies own.
   *
   * Merged here rather than at each call site so that everything reading a
   * detail schema — patch validation on `PUT /user`, the filter query behind
   * username lookup, device linking — sees the same shape. Strategies are
   * configured per application, not per user type, so every user type gets the
   * same `$auth_*` fields.
   *
   * Returns null for a user type the application never declared; the merge does
   * NOT invent a schema for one.
   */
  public getUserDetailSchema(userType: string = 'default'): NexxusUserDetailSchema | null {
    const userDetailSchema = this.data.auth?.userDetailSchema;

    if (!userDetailSchema) {
      return null;
    }

    const declared = userDetailSchema[userType];

    if (!declared) {
      return null;
    }

    return { ...declared, ...this.authDetailSchema };
  }

  /**
   * Per-user-type config map, or `null` when auth is disabled. For an
   * application that declares no user types, it holds the `default` type the
   * constructor adds.
   */
  public getUserTypes(): { [userType: string]: NexxusUserTypeConfig } | null {
    return this.data.auth?.userTypes ?? null;
  }

  /**
   * The `details` fields a user of `userType` shows on their public profile:
   * the type's `public` list. Empty for a type without one, or one this
   * application doesn't declare.
   */
  public getPublicDetailFields(userType: string): readonly string[] {
    const userTypes = this.getUserTypes() ?? {};

    return Object.hasOwn(userTypes, userType) ? userTypes[userType]!.public ?? [] : [];
  }

  public hasAuthEnabled(): boolean {
    return !!this.data.auth;
  }

  /**
   * Whether this app has ACLs enabled. When false, the Writer skips field-cache
   * maintenance and the API skips ACL checks.
   */
  public isAclEnabled(): boolean {
    return this.data.auth?.acl === true;
  }

  /**
   * Replace this app's ACL role managers. Called at boot by the API/worker
   * with one manager per role loaded for the app (the framework default plus
   * any persisted `acl` documents). Keyed by role name for lookup.
   */
  public setRoleManagers(managers: NexxusAclManager[]): void {
    this.roleManagers = new Map(managers.map(manager => [manager.getRoleName(), manager]));
  }

  /** The manager for a single role by name, or undefined if not loaded. */
  public getRoleManager(name: string): NexxusAclManager | undefined {
    return this.roleManagers.get(name);
  }

  /** All loaded role managers, keyed by role name. */
  public getRoleManagers(): Map<string, NexxusAclManager> {
    return this.roleManagers;
  }

  /**
   * Top-level field names in `modelType` flagged `acl: true` — the app-declared
   * fields the Writer mirrors into the Redis field cache (on top of the
   * always-cached builtin fields: id, userId, createdAt). Empty set for an
   * unknown model type. Nested acl flags are not resolved here (a later
   * extension); an object/array field flagged `acl` is cached whole.
   */
  public getAclFields(modelType: string): Set<string> {
    const appModelDef = this.data.schema[modelType];
    const aclFields = new Set<string>();

    if (!appModelDef) {
      return aclFields;
    }

    for (const [fieldName, fieldDef] of Object.entries(appModelDef.fields)) {
      if (fieldDef.acl === true) {
        aclFields.add(fieldName);
      }
    }

    return aclFields;
  }

  /**
   * Runtime field schema for one of the developer-declared models in this
   * application's `schema` field. Built-in models (user, application) have
   * their own static `getModelSchema` and are not resolved here.
   *
   * When the model is `subscribable: false`, every queryable field (primitives
   * and primitive-element arrays) is force-marked `filterable: true`
   * recursively — that's how the "traditional-DB, all-fields-filterable"
   * behaviour lands in downstream FilterQuery validation without those callers
   * needing to know about the flag.
   */
  public getAppModelSchema(modelType: string): NexxusModelDef {
    const appModelDef = this.data.schema[modelType];

    if (!appModelDef) {
      throw new UnknownModelTypeException(`Unknown app model type: ${modelType}`);
    }

    const fields = structuredClone(appModelDef.fields);

    if (this.hasAuthEnabled()) {
      fields.userId = { type: 'string', required: true, filterable: true };
    }

    if (appModelDef.subscribable === false) {
      NexxusApplication.markAllFilterable(fields);
    }

    return fields;
  }

  /**
   * Recursively force `filterable: true` on every queryable field def: every
   * primitive, and every primitive-element array (membership-queryable via
   * eq/ne/in). Object fields recurse into their properties; arrays of objects
   * are left alone (they can't be membership-queried). Mutates in place —
   * callers pass a clone.
   */
  private static markAllFilterable(fields: Record<string, NexxusFieldDef>): void {
    for (const def of Object.values(fields)) {
      if (def.type === 'object') {
        NexxusApplication.markAllFilterable(def.properties);
      } else if (def.type === 'array') {
        if (def.arrayType !== 'object') {
          def.filterable = true;
        }
      } else {
        def.filterable = true;
      }
    }
  }

  /**
   * Whether the given model type accepts subscribe/unsubscribe. Default:
   * true (existing behaviour when the flag is unspecified).
   */
  public isSubscribable(modelType: string): boolean {
    const appModelDef = this.data.schema[modelType];

    if (!appModelDef) {
      throw new UnknownModelTypeException(`Unknown app model type: ${modelType}`);
    }

    return appModelDef.subscribable !== false;
  }

  /**
   * Whether the given model type is create-only and never stored (the
   * update, delete, get, search and count routes reject it). Default: false.
   */
  public isTransient(modelType: string): boolean {
    const appModelDef = this.data.schema[modelType];

    if (!appModelDef) {
      throw new UnknownModelTypeException(`Unknown app model type: ${modelType}`);
    }

    return appModelDef.transient === true;
  }

  /**
   * Runtime field schema for Application records. Static because the schema
   * is global — not per-app.
   */
  public static getModelSchema(): NexxusModelDef {
    return { ...NEXXUS_BUILTIN_MODEL_SCHEMAS.application };
  }

  public getAppModelFieldType(modelType: string, fieldPath: string): string | undefined {
    const appModelFieldType = Dot.getProperty(this.getSchema(), `${modelType}.fields.${fieldPath}.type`);

    return appModelFieldType as string | undefined;
  }

  /**
   * Every field a FilterQuery can test on this model: the universal ones (`id`,
   * `createdAt`, `updatedAt`), the declared ones marked filterable, and `userId`
   * on an application with users.
   */
  public getModelFilterableFields(modelType: string): Set<string> {
    const modelDef = this.getSchema()[modelType];
    const filterableFields: Set<string> = new Set();

    if (!modelDef) {
      return filterableFields;
    }

    // Route through `getAppModelSchema` so we pick up the auto-marked
    // filterable fields on non-subscribable models (and the userId
    // injection when auth is enabled), plus the universal fields, as
    // FilterQuery does. The traversal below then only needs to look at the
    // `filterable` flag.
    const fields: Record<string, NexxusFieldDef> = { ...NEXXUS_UNIVERSAL_FIELDS, ...this.getAppModelSchema(modelType) };

    const collectFilterableFields = (
      subFields: Record<string, NexxusFieldDef>,
      prefix: string = ''
    ): void => {
      for (const [fieldName, fieldDef] of Object.entries(subFields)) {
        const fieldPath = prefix ? `${prefix}.${fieldName}` : fieldName;

        if (fieldDef.type === 'object') {
          collectFilterableFields(fieldDef.properties, fieldPath);
        } else if (fieldDef.filterable) {
          // Primitive or primitive-element array marked filterable. The array's
          // own path is collected (membership is matched against the whole
          // array), not traversed into.
          filterableFields.add(fieldPath);
        }
      }
    };

    collectFilterableFields(fields);

    return filterableFields;
  }
}
