import { describe, it, expect } from 'vitest';
import {
  NexxusApplication,
  DEFAULT_ACL_ROLE_ID,
  UnknownModelTypeException,
  type INexxusApplication
} from '@mayhem93/nexxus-core-lib';

/** A valid minimal application document, with per-test overrides. */
const makeData = (overrides: Record<string, unknown> = {}): INexxusApplication => ({
  id: 'app1',
  type: 'application',
  name: 'Test App',
  signingSecret: 'secret',
  schema: { runs: { fields: { note: { type: 'string', required: false } } } },
  ...overrides,
} as INexxusApplication);

/** Valid minimal auth block, with per-test overrides. */
const withAuth = (authOverrides: Record<string, unknown> = {}): INexxusApplication => makeData({
  auth: { strategies: { local: {} }, userDetailSchema: { default: {} }, ...authOverrides },
});

describe('NexxusApplication constructor', () => {
  it('constructs a minimal valid app and forces type=application', () => {
    const app = new NexxusApplication(makeData());

    expect(app.getData().type).toBe('application');
    expect(app.getData().name).toBe('Test App');
  });

  it('defaults defaultLimit=10 and maxLimit=100', () => {
    const app = new NexxusApplication(makeData());

    expect(app.getData().defaultLimit).toBe(10);
    expect(app.getData().maxLimit).toBe(100);
  });

  it('defaults subscribable=true and transient=false per model', () => {
    const app = new NexxusApplication(makeData());

    expect(app.isSubscribable('runs')).toBe(true);
    expect(app.isTransient('runs')).toBe(false);
  });

  it('rejects an empty schema', () => {
    expect(() => new NexxusApplication(makeData({ schema: {} }))).toThrow(/schema cannot be empty/);
  });

  it('rejects a reserved app-scoped model name (acl / user)', () => {
    expect(() => new NexxusApplication(makeData({ schema: { acl: { fields: {} } } })))
      .toThrow(/reserved app-scoped built-in/);
    expect(() => new NexxusApplication(makeData({ schema: { user: { fields: {} } } })))
      .toThrow(/reserved app-scoped built-in/);
  });

  it('rejects a schema entry that is not an object', () => {
    expect(() => new NexxusApplication(makeData({ schema: { runs: null } }))).toThrow(/must be an object/);
  });

  it('rejects a model without a fields object', () => {
    expect(() => new NexxusApplication(makeData({ schema: { runs: {} } }))).toThrow(/must have a "fields" object/);
  });

  it('rejects the invalid subscribable=false + transient=true combo', () => {
    expect(() => new NexxusApplication(makeData({
      schema: { runs: { fields: { note: { type: 'string' } }, subscribable: false, transient: true } },
    }))).toThrow(/cannot be both non-subscribable and transient/);
  });

  it('rejects a non-boolean subscribable / transient flag', () => {
    expect(() => new NexxusApplication(makeData({ schema: { runs: { fields: { note: { type: 'string' } }, subscribable: 'x' } } })))
      .toThrow(/"subscribable" must be a boolean/);
    expect(() => new NexxusApplication(makeData({ schema: { runs: { fields: { note: { type: 'string' } }, transient: 'x' } } })))
      .toThrow(/"transient" must be a boolean/);
  });

  it('rejects every reserved field name in a model, version included', () => {
    for (const name of [ 'id', 'createdAt', 'updatedAt', 'appId', 'userId', 'type', 'version' ]) {
      expect(() => new NexxusApplication(makeData({
        schema: { runs: { fields: { [name]: { type: 'string' } } } },
      }))).toThrow(new RegExp(`declares a field "${name}", which is a Nexxus-reserved name`));
    }
  });

  /** System fields only live at the root of a model, so the names are free below it. */
  it('allows a reserved name on a field nested in an object', () => {
    expect(() => new NexxusApplication(makeData({
      schema: { runs: { fields: { meta: { type: 'object', properties: { version: { type: 'int' } } } } } },
    }))).not.toThrow();
  });

  it('requires a name', () => {
    expect(() => new NexxusApplication(makeData({ name: undefined }))).toThrow(/"name" is required/);
  });

  /**
   * Required for EVERY app, not just those with auth — device tokens are signed
   * with it and they exist whether or not the app has users.
   */
  it('requires a non-empty signingSecret, with or without auth', () => {
    expect(() => new NexxusApplication(makeData({ signingSecret: undefined })))
      .toThrow(/"signingSecret" is required/);
    expect(() => new NexxusApplication(makeData({ signingSecret: '' })))
      .toThrow(/"signingSecret" is required/);
    expect(() => new NexxusApplication(makeData({ signingSecret: 123 })))
      .toThrow(/"signingSecret" is required/);
  });

  it('exposes the signing secret', () => {
    expect(new NexxusApplication(makeData()).getSigningSecret()).toBe('secret');
  });

  it('rejects defaultLimit <= 10', () => {
    expect(() => new NexxusApplication(makeData({ defaultLimit: 5 }))).toThrow(/defaultLimit/);
  });

  it('rejects maxLimit below defaultLimit', () => {
    expect(() => new NexxusApplication(makeData({ defaultLimit: 20, maxLimit: 15 }))).toThrow(/maxLimit/);
  });

  it('rejects a non-string description', () => {
    expect(() => new NexxusApplication(makeData({ description: 123 }))).toThrow(/"description" must be a string/);
  });
});

describe('NexxusApplication auth + acl', () => {
  it('requires a non-empty strategies map', () => {
    expect(() => new NexxusApplication(withAuth({ strategies: {} }))).toThrow(/strategies/);
  });

  it('requires userDetailSchema', () => {
    expect(() => new NexxusApplication(makeData({ auth: { strategies: { local: {} } } })))
      .toThrow(/userDetailSchema/);
  });

  it('adds the default user type, with the framework default role, when none are declared', () => {
    for (const userTypes of [ undefined, {} ]) {
      const app = new NexxusApplication(withAuth({ userTypes }));

      expect(app.getUserTypes()).toEqual({ default: { roles: [DEFAULT_ACL_ROLE_ID] } });
    }
  });

  it('keeps declared user types as they are, without adding default', () => {
    const app = new NexxusApplication(withAuth({ userTypes: { driver: { roles: ['DriverRole'] } } }));

    expect(app.getUserTypes()).toEqual({ driver: { roles: ['DriverRole'] } });
  });

  it('defaults auth.acl to false → isAclEnabled() is false', () => {
    expect(new NexxusApplication(withAuth()).isAclEnabled()).toBe(false);
  });

  it('isAclEnabled() is true when auth.acl is true', () => {
    expect(new NexxusApplication(withAuth({ acl: true })).isAclEnabled()).toBe(true);
  });

  it('rejects a non-boolean auth.acl', () => {
    expect(() => new NexxusApplication(withAuth({ acl: 'yes' }))).toThrow(/"auth.acl" must be a boolean/);
  });

  it('defaults the session lifetimes to one hour and 30 days, auth or not', () => {
    for (const data of [ makeData(), withAuth() ]) {
      const app = new NexxusApplication(data);

      expect(app.getJwtExpiresIn()).toBe(60 * 60);
      expect(app.getRefreshTokenExpiresIn()).toBe(30 * 24 * 60 * 60);
    }
  });

  it('keeps the session lifetimes an application declares', () => {
    const app = new NexxusApplication(makeData({ session: { jwtExpiresIn: 900, refreshTokenExpiresIn: 7 * 86400 } }));

    expect(app.getJwtExpiresIn()).toBe(900);
    expect(app.getRefreshTokenExpiresIn()).toBe(7 * 86400);
  });

  it('bounds session.jwtExpiresIn to 600–7200 whole seconds, inclusive', () => {
    for (const bad of [ 599, 7201, 900.5, '3600' ]) {
      expect(() => new NexxusApplication(makeData({ session: { jwtExpiresIn: bad } })))
        .toThrow(/"session.jwtExpiresIn" must be a whole number of seconds between 600 and 7200/);
    }

    expect(new NexxusApplication(makeData({ session: { jwtExpiresIn: 600 } })).getJwtExpiresIn()).toBe(600);
    expect(new NexxusApplication(makeData({ session: { jwtExpiresIn: 7200 } })).getJwtExpiresIn()).toBe(7200);
  });

  it('bounds session.refreshTokenExpiresIn to 1–365 days of whole seconds, inclusive', () => {
    for (const bad of [ 86399, 31536001, 86400.5 ]) {
      expect(() => new NexxusApplication(makeData({ session: { refreshTokenExpiresIn: bad } })))
        .toThrow(/"session.refreshTokenExpiresIn" must be a whole number of seconds between 86400 and 31536000/);
    }

    expect(new NexxusApplication(makeData({ session: { refreshTokenExpiresIn: 86400 } })).getRefreshTokenExpiresIn()).toBe(86400);
    expect(new NexxusApplication(makeData({ session: { refreshTokenExpiresIn: 31536000 } })).getRefreshTokenExpiresIn()).toBe(31536000);
  });

  it('rejects a session block that is not an object', () => {
    for (const bad of [ 'nope', null ]) {
      expect(() => new NexxusApplication(makeData({ session: bad }))).toThrow(/"session" must be an object/);
    }
  });

  it('rejects a non-object auth block', () => {
    expect(() => new NexxusApplication(makeData({ auth: 'nope' }))).toThrow(/"auth" must be an object/);
  });

  it('rejects a non-object userTypes', () => {
    expect(() => new NexxusApplication(withAuth({ userTypes: 'nope' }))).toThrow(/userTypes/);
  });

  it('hasAuthEnabled + getUserTypes reflect the presence of auth', () => {
    expect(new NexxusApplication(withAuth()).hasAuthEnabled()).toBe(true);
    expect(new NexxusApplication(makeData()).hasAuthEnabled()).toBe(false);
    expect(new NexxusApplication(makeData()).getUserTypes()).toBeNull();
  });
});

describe('NexxusApplication user types — public details', () => {
  /** Default users have three details and drivers one; the user types are the test's. */
  const withPublic = (userTypes: Record<string, unknown>): INexxusApplication => withAuth({
    userDetailSchema: {
      default: {
        displayName: { type: 'string' },
        phone: { type: 'string' },
        address: { type: 'object', properties: { city: { type: 'string' } } },
      },
      driver: { license: { type: 'string' } },
    },
    userTypes,
  });

  it('keeps a user type\'s public fields', () => {
    const app = new NexxusApplication(withPublic({ driver: { roles: [ 'DriverRole' ], public: [ 'license' ] } }));

    expect(app.getUserTypes()!.driver).toEqual({ roles: [ 'DriverRole' ], public: [ 'license' ] });
    expect(app.getPublicDetailFields('driver')).toEqual([ 'license' ]);
  });

  it('keeps a declared default type\'s own roles and public fields', () => {
    const app = new NexxusApplication(withPublic({ default: { roles: [ 'Other' ], public: [ 'displayName', 'address' ] } }));

    expect(app.getUserTypes()!.default).toEqual({ roles: [ 'Other' ], public: [ 'displayName', 'address' ] });
    expect(app.getPublicDetailFields('default')).toEqual([ 'displayName', 'address' ]);
  });

  it('shows no fields for a type without a public list, or one the application does not declare', () => {
    const app = new NexxusApplication(withPublic({ driver: {} }));

    for (const userType of [ 'default', 'driver', 'ghost', 'constructor' ]) {
      expect(app.getPublicDetailFields(userType)).toEqual([]);
    }
  });

  it('rejects a public list that is not an array of strings', () => {
    for (const bad of [ 'displayName', [ 'displayName', 5 ], { displayName: true } ]) {
      expect(() => new NexxusApplication(withPublic({ default: { public: bad } })))
        .toThrow('Application "auth.userTypes.default.public" must be an array of strings');
    }
  });

  it('rejects the fields the type\'s detail schema does not declare, naming each', () => {
    // A nested path and a reserved `$` field aren't declared top-level fields either.
    expect(() => new NexxusApplication(withPublic({ default: { public: [ 'displayName', 'ghost', 'address.city', '$auth_google' ] } })))
      .toThrow(
        'Application "auth.userTypes.default.public" names field(s) "ghost", "address.city", "$auth_google" '
        + 'that "auth.userDetailSchema.default" doesn\'t declare'
      );
  });

  it('checks each type against its own detail schema', () => {
    // `license` is the driver's, not the default type's.
    expect(() => new NexxusApplication(withPublic({ default: { public: [ 'license' ] } }))).toThrow(/names field\(s\) "license"/);
    // A type with no detail schema has nothing to show.
    expect(() => new NexxusApplication(withPublic({ courier: { public: [ 'license' ] } })))
      .toThrow('Application "auth.userTypes.courier.public" names field(s) "license" that "auth.userDetailSchema.courier" doesn\'t declare');
  });
});

describe('NexxusApplication schema — enum', () => {
  const withFields = (fields: Record<string, unknown>): INexxusApplication => makeData({ schema: { posts: { fields } } });
  const ONLY_STRINGS = 'has an "enum", which only a string field can have';
  const NOT_A_LIST = 'has an "enum" that isn\'t a non-empty array of strings';

  it('takes an enum on a string field, at any depth', () => {
    expect(() => new NexxusApplication(withFields({
      status: { type: 'string', enum: [ 'draft', 'published' ] },
      meta:   { type: 'object', properties: { tone: { type: 'string', enum: [ 'calm' ] } } },
      steps:  { type: 'array', arrayType: 'object', properties: { kind: { type: 'string', enum: [ 'a', 'b' ] } } },
    }))).not.toThrow();
  });

  it('treats an enum of null as none', () => {
    expect(() => new NexxusApplication(withFields({ count: { type: 'int', enum: null } }))).not.toThrow();
  });

  it('refuses an enum on any other kind of field, naming the field', () => {
    const fields = {
      count:  { type: 'int' },
      ratio:  { type: 'float' },
      active: { type: 'boolean' },
      when:   { type: 'date' },
      tags:   { type: 'array', arrayType: 'string' },
      meta:   { type: 'object', properties: {} },
    };

    for (const [ name, def ] of Object.entries(fields)) {
      expect(() => new NexxusApplication(withFields({ [name]: { ...def, enum: [ 'a' ] } })))
        .toThrow(`Application schema: model "posts" field "${name}" ${ONLY_STRINGS}`);
    }
  });

  it('finds one inside objects, and inside the objects of an array', () => {
    expect(() => new NexxusApplication(withFields({
      meta: { type: 'object', properties: { inner: { type: 'object', properties: { level: { type: 'int', enum: [ '1' ] } } } } },
    }))).toThrow(`Application schema: model "posts" field "meta.inner.level" ${ONLY_STRINGS}`);

    expect(() => new NexxusApplication(withFields({
      steps: { type: 'array', arrayType: 'object', properties: { done: { type: 'boolean', enum: [ 'yes' ] } } },
    }))).toThrow(`Application schema: model "posts" field "steps.done" ${ONLY_STRINGS}`);
  });

  it('refuses an enum that is not a non-empty array of strings', () => {
    for (const bad of [ 'draft', [], [ 'draft', 5 ], { draft: true } ]) {
      expect(() => new NexxusApplication(withFields({ status: { type: 'string', enum: bad } })))
        .toThrow(`Application schema: model "posts" field "status" ${NOT_A_LIST}`);
    }
  });

  it('checks the user detail schemas the same way', () => {
    const withTier = (tier: Record<string, unknown>): INexxusApplication => withAuth({ userDetailSchema: { default: { tier } } });

    expect(() => new NexxusApplication(withTier({ type: 'string', enum: [ 'gold', 'silver' ] }))).not.toThrow();
    expect(() => new NexxusApplication(withTier({ type: 'int', enum: [ 'gold' ] })))
      .toThrow(`Application "auth.userDetailSchema.default" field "tier" ${ONLY_STRINGS}`);
    expect(() => new NexxusApplication(withTier({ type: 'string', enum: [] })))
      .toThrow(`Application "auth.userDetailSchema.default" field "tier" ${NOT_A_LIST}`);
  });
});

describe('NexxusApplication connections', () => {
  it('lets a device hold 20 connections at once by default, auth or not', () => {
    for (const data of [ makeData(), withAuth() ]) {
      expect(new NexxusApplication(data).getMaxConnectionsPerDevice()).toBe(20);
    }
  });

  it('keeps the cap an application declares', () => {
    expect(new NexxusApplication(makeData({ connections: { maxPerDevice: 3 } })).getMaxConnectionsPerDevice()).toBe(3);
  });

  it('bounds connections.maxPerDevice to 1–100 whole connections, inclusive', () => {
    for (const bad of [ 0, 101, 2.5, '20' ]) {
      expect(() => new NexxusApplication(makeData({ connections: { maxPerDevice: bad } })))
        .toThrow(/"connections.maxPerDevice" must be a whole number between 1 and 100/);
    }

    expect(new NexxusApplication(makeData({ connections: { maxPerDevice: 1 } })).getMaxConnectionsPerDevice()).toBe(1);
    expect(new NexxusApplication(makeData({ connections: { maxPerDevice: 100 } })).getMaxConnectionsPerDevice()).toBe(100);
  });

  it('rejects a connections block that is not an object', () => {
    for (const bad of [ 'nope', null ]) {
      expect(() => new NexxusApplication(makeData({ connections: bad }))).toThrow(/"connections" must be an object/);
    }
  });
});

describe('NexxusApplication rateLimit', () => {
  it('has no rate-limit settings of its own unless it declares them', () => {
    const app = new NexxusApplication(makeData());

    expect(app.getRateLimit()).toEqual({});
    expect(app.getData().rateLimit).toBeUndefined();
  });

  it('keeps the fields it declares and leaves the others unset, for the deployment to fill', () => {
    const app = new NexxusApplication(makeData({ rateLimit: { enabled: true } }));

    expect(app.getRateLimit().enabled).toBe(true);
    expect(app.getRateLimit().factor).toBeUndefined();
    expect(new NexxusApplication(makeData({ rateLimit: { enabled: false, factor: 2.5 } })).getRateLimit())
      .toEqual({ enabled: false, factor: 2.5 });
  });

  it('drops a field it does not know', () => {
    const app = new NexxusApplication(makeData({ rateLimit: { factor: 3, burst: 9 } }));

    expect(app.getData().rateLimit).not.toHaveProperty('burst');
    expect(app.getRateLimit()).toEqual({ factor: 3 });
  });

  it('bounds rateLimit.factor to 1–100, fractions included', () => {
    for (const bad of [ 0.5, 0, 101, Number.NaN, Number.POSITIVE_INFINITY, '2' ]) {
      expect(() => new NexxusApplication(makeData({ rateLimit: { factor: bad } })))
        .toThrow(/"rateLimit.factor" must be a number between 1 and 100/);
    }

    for (const good of [ 1, 1.5, 100 ]) {
      expect(new NexxusApplication(makeData({ rateLimit: { factor: good } })).getRateLimit().factor).toBe(good);
    }
  });

  it('rejects a rateLimit.enabled that is not a boolean', () => {
    for (const bad of [ 'yes', 1 ]) {
      expect(() => new NexxusApplication(makeData({ rateLimit: { enabled: bad } })))
        .toThrow(/"rateLimit.enabled" must be a boolean/);
    }
  });

  it('rejects a rateLimit block that is not an object', () => {
    for (const bad of [ 'nope', null ]) {
      expect(() => new NexxusApplication(makeData({ rateLimit: bad }))).toThrow(/"rateLimit" must be an object/);
    }
  });
});

describe('NexxusApplication accessors', () => {
  it('getAppModelSchema injects a filterable userId when auth is enabled', () => {
    const app = new NexxusApplication(withAuth());

    expect(app.getAppModelSchema('runs').userId).toEqual({ type: 'string', required: true, filterable: true });
  });

  it('getAppModelSchema does not inject userId without auth', () => {
    expect(new NexxusApplication(makeData()).getAppModelSchema('runs').userId).toBeUndefined();
  });

  it('getAppModelSchema throws for an unknown model', () => {
    const app = new NexxusApplication(makeData());

    expect(() => app.getAppModelSchema('ghost')).toThrow(UnknownModelTypeException);
    expect(() => app.getAppModelSchema('ghost')).toThrow(/Unknown app model type/);
  });

  it('static getModelSchema returns the application model schema', () => {
    expect(NexxusApplication.getModelSchema()).toHaveProperty('name');
  });

  it('getAclFields returns only fields flagged acl:true', () => {
    const app = new NexxusApplication(makeData({
      schema: { runs: { fields: { owner: { type: 'string', acl: true }, note: { type: 'string' } } } },
    }));

    expect(app.getAclFields('runs')).toEqual(new Set(['owner']));
  });

  it('getAclFields returns an empty set for an unknown model', () => {
    expect(new NexxusApplication(makeData()).getAclFields('ghost')).toEqual(new Set());
  });

  it('a non-subscribable model force-marks primitives and primitive-arrays filterable (not object-arrays)', () => {
    const app = new NexxusApplication(makeData({
      schema: {
        logs: {
          fields: {
            msg: { type: 'string' },
            levels: { type: 'array', arrayType: 'string' },
            entries: { type: 'array', arrayType: 'object', properties: {} },
          },
          subscribable: false,
        },
      },
    }));

    const filterable = app.getModelFilterableFields('logs');

    expect(filterable.has('msg')).toBe(true);
    expect(filterable.has('levels')).toBe(true);     // primitive-element array
    expect(filterable.has('entries')).toBe(false);   // array of objects
  });

  it('role manager map: set / get / getAll', () => {
    const app = new NexxusApplication(makeData());
    // Application only stores managers keyed by name — a minimal stand-in with
    // getRoleName is enough to test the map plumbing (the real NexxusAclManager
    // sits above Application in the dependency order).
    const managerA = { getRoleName: () => 'RoleA' } as never;

    app.setRoleManagers([managerA]);

    expect(app.getRoleManager('RoleA')).toBe(managerA);
    expect(app.getRoleManager('missing')).toBeUndefined();
    expect(app.getRoleManagers().size).toBe(1);
  });

  it('isSubscribable / isTransient throw for an unknown model', () => {
    const app = new NexxusApplication(makeData());

    expect(() => app.isSubscribable('ghost')).toThrow(/Unknown app model type/);
    expect(() => app.isTransient('ghost')).toThrow(/Unknown app model type/);
  });

  it('getAppModelFieldType returns a field type, or undefined when unknown', () => {
    const app = new NexxusApplication(makeData());

    expect(app.getAppModelFieldType('runs', 'note')).toBe('string');
    expect(app.getAppModelFieldType('runs', 'ghost')).toBeUndefined();
  });

  it('getUserDetailSchema returns the per-type schema, else null', () => {
    const withDetails = new NexxusApplication(withAuth({ userDetailSchema: { default: {}, driver: { license: { type: 'string' } } } }));

    expect(withDetails.getUserDetailSchema('driver')).toEqual({ license: { type: 'string' } });
    expect(withDetails.getUserDetailSchema('unknown')).toBeNull();
    // No auth → no user-detail schema at all.
    expect(new NexxusApplication(makeData()).getUserDetailSchema()).toBeNull();
  });

  it('getModelFilterableFields collects primitives, nested fields, and filterable arrays', () => {
    const app = new NexxusApplication(makeData({
      schema: {
        orders: {
          fields: {
            code: { type: 'string', filterable: true },
            meta: { type: 'object', properties: { region: { type: 'string', filterable: true }, note: { type: 'string' } } },
            tags: { type: 'array', arrayType: 'string', filterable: true },
            rawTags: { type: 'array', arrayType: 'string' },
          },
        },
      },
    }));

    const filterable = app.getModelFilterableFields('orders');

    expect(filterable.has('code')).toBe(true);
    expect(filterable.has('meta.region')).toBe(true);
    expect(filterable.has('meta.note')).toBe(false);
    expect(filterable.has('tags')).toBe(true);      // filterable array included
    expect(filterable.has('rawTags')).toBe(false);  // non-filterable array excluded
  });

  it('getModelFilterableFields includes the universal fields a filter can always test', () => {
    const app = new NexxusApplication(makeData({
      schema: { orders: { fields: { code: { type: 'string' } } } },
    }));

    expect([ ...app.getModelFilterableFields('orders') ]).toEqual([ 'id', 'createdAt', 'updatedAt' ]);
  });

  it('getModelFilterableFields returns an empty set for an unknown model', () => {
    expect(new NexxusApplication(makeData()).getModelFilterableFields('ghost').size).toBe(0);
  });

  it('a non-subscribable model force-marks nested object primitives filterable', () => {
    const app = new NexxusApplication(makeData({
      schema: {
        audit: { fields: { meta: { type: 'object', properties: { level: { type: 'string' } } } }, subscribable: false },
      },
    }));

    expect(app.getModelFilterableFields('audit').has('meta.level')).toBe(true);
  });
});
