import { NexxusApiBaseRoute } from '../BaseRoute';
import {
  InvalidAuthMethodException,
  InvalidParametersException,
  NotFoundException,
  ServerErrorException,
  UserAlreadyExistsException
} from '../Exceptions';
import {
  type NexxusApiRequest,
  type NexxusApiResponse,
  NexxusApi
} from '../Api';
import {
  RequiredHeadersMiddleware,
  AppExistsMiddleware,
  AuthMiddleware,
  RequiresUserMiddleware
} from '../middlewares';
import { NexxusAuthStrategy } from '../auth';
import { NexxusApiDeviceRegistration } from '../DeviceRegistration';
import { NexxusApiRateLimit } from '../RateLimit';
import { NexxusApiBatch } from '../Batch';

import {
  InvalidJsonPatchException,
  NexxusJsonPatch,
  NexxusUser,
  isReservedUserDetailField,
  type INexxusUser,
  type NexxusJsonPatchConstructor,
  type NexxusJsonPatchMetadata,
  type NexxusJsonPatchOperation,
  type NexxusModelDef,
} from '@mayhem93/nexxus-core-lib';

import type { Router, RequestHandler } from 'express';
import { randomUUID } from 'node:crypto';

type UserRegisterRequestBody = {
  username: string;
  password: string;
  userType?: string;
  /**
   * No `device` here, deliberately. Registration always creates the account's
   * first device and takes no say in it: a hint asks to reuse something the
   * caller already owns, and wanting a device is the reason to register at all.
   * Only authenticating an existing account may hint. To rename the device
   * afterwards, `PUT /device`.
   */
  [key: string]: any; // Additional user fields specified by app schema
};

type UserUpdateRequestBody = {
  /** Applied in order, as one write. */
  patches: Array<NexxusJsonPatchOperation>;
}

interface UserRegisterRequest extends NexxusApiRequest {
  body: UserRegisterRequestBody;
}

interface UserUpdateRequest extends NexxusApiRequest {
  body: UserUpdateRequestBody;
}

interface UserProfileRequest extends NexxusApiRequest {
  params: {
    userId: string;
  };
}

export default class UserRoute extends NexxusApiBaseRoute {
  /**
   * `username` included: OAuth strategies find an account by its username (the
   * provider's email), so renaming one would cut it off from its provider — and
   * a rename couldn't be checked against the usernames already taken.
   */
  private static readonly forbiddenUpdatePaths = ['username', 'userType', 'authProviders', 'devices', 'createdAt', 'updatedAt'];

  /** What an update has its write return, to answer with the account as stored after it. */
  private static readonly ACCOUNT_FIELDS: ReadonlySet<string> = new Set([ 'username', 'userType', 'authProviders', 'details', 'appId' ]);

  /**
   * Whether a patch path targets something the user may not write.
   *
   * Beyond the exact list above, anything under a reserved `details.$…` key is
   * off limits: those subtrees are written by auth strategies at login, and a
   * client that could edit `details.$auth_google.id` could repoint its account
   * at another person's provider identity. Prefix-matched rather than
   * enumerated so a strategy added later is covered without touching this.
   */
  private static isForbiddenUpdatePath(path: string): boolean {
    if (UserRoute.forbiddenUpdatePaths.includes(path)) {
      return true;
    }

    const [ root, detailField ] = path.split('.');

    return root === 'details' && detailField !== undefined && isReservedUserDetailField(detailField);
  }

  constructor(appRouter: Router) {
    super('/user', appRouter);
  }

  protected registerRoutes(): void {
    this.router.use(RequiredHeadersMiddleware('nxx-app-id') as RequestHandler);
    this.router.use(AppExistsMiddleware() as RequestHandler);

    this.router.post('/register',
      NexxusApiRateLimit.limiter('POST /user/register'),
      this.register.bind(this) as RequestHandler
    );
    this.router.get('/me',
      AuthMiddleware as RequestHandler,
      RequiresUserMiddleware as RequestHandler,
      NexxusApiRateLimit.limiter('GET /user/me'),
      this.me.bind(this) as RequestHandler
    );
    this.router.get('/profile/:userId',
      AuthMiddleware as RequestHandler,
      RequiresUserMiddleware as RequestHandler,
      NexxusApiRateLimit.limiter('GET /user/profile/{userId}'),
      this.profile.bind(this) as RequestHandler<UserProfileRequest['params']>
    );
    this.router.put('/',
      AuthMiddleware as RequestHandler,
      RequiresUserMiddleware as RequestHandler,
      NexxusApiRateLimit.limiter('PUT /user'),
      this.update.bind(this) as RequestHandler
    );
  }

  /** The signed-in user's account as stored now: the token doesn't carry its `details`. */
  private async me(req: NexxusApiRequest, res: NexxusApiResponse): Promise<void> {
    const appId = req.headers['nxx-app-id'] as string;
    // Non-null: RequiresUserMiddleware is wired on this route.
    const userId = req.user!.id;
    const stored = (await NexxusApi.database.getItems({ ids: [ userId ], type: 'user', appId })).get(userId);

    // The token outlived the account.
    if (!stored) {
      throw new NotFoundException(`User "${userId}" no longer exists`);
    }

    res.status(200).json(NexxusAuthStrategy.convertToApiAccount(stored.getData()));
  }

  /**
   * A user's public profile, for any signed-in user of the application: their
   * `id`, and the `details` fields their user type makes public that they have
   * set.
   */
  private async profile(req: UserProfileRequest, res: NexxusApiResponse): Promise<void> {
    const appId = req.headers['nxx-app-id'] as string;
    // Non-null: AppExistsMiddleware is wired on this router.
    const app = NexxusApi.getStoredApp(appId)!;
    const { userId } = req.params;
    const stored = (await NexxusApi.database.getItems({ ids: [ userId ], type: 'user', appId })).get(userId);

    if (!stored) {
      throw new NotFoundException(`User "${userId}" not found`);
    }

    const { id, userType, details = {} } = stored.getData();
    const shown = app.getPublicDetailFields(userType).filter(field => Object.hasOwn(details, field));

    res.status(200).json({ id, details: Object.fromEntries(shown.map(field => [ field, details[field] ])) });
  }

  private async register(req: UserRegisterRequest, res: NexxusApiResponse): Promise<void> {
    const appId = req.headers['nxx-app-id'] as string;
    // `userType` is pulled out alongside the credentials because it is a request
    // parameter, not a profile field — left in the rest it would ride into
    // `details` and be persisted as if it were part of someone's profile.
    //
    // `device` is NOT stripped any more, and that is the point: it is no longer a
    // parameter of this route, so it falls into `details` and the closed schema
    // rejects it like any other undeclared field. A client still sending one is
    // told so rather than having it silently swallowed.
    const { username, password, userType: _userType, ...details } = req.body;
    // Non-null: AppExistsMiddleware is wired on this router.
    const app = NexxusApi.getStoredApp(appId)!;

    // Not covered by RequiresUserMiddleware — this route CREATES the user, so
    // it runs without one. It still only makes sense on an app with auth.
    if (!app.hasAuthEnabled()) {
      throw new InvalidAuthMethodException('Authentication is not enabled for this application');
    }

    const userType = req.body.userType || 'default';

    if (!app.getUserTypes()?.[userType]) {
      throw new InvalidParametersException(`Invalid user type "${userType}"`);
    }

    // Validate required fields
    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      throw new InvalidParametersException('Username and password are required');
    }

    // Look up THIS application's local strategy instance. The deployment-wide
    // `hasAuthStrategy('local')` check is no longer sufficient — the strategy
    // class might be registered but absent from this app's `auth.strategies`.
    const localStrategy = NexxusApi.instance.getAppAuthStrategy(appId, 'local');

    if (!localStrategy) {
      throw new InvalidAuthMethodException('Local authentication is not available for this application');
    }

    // Looked up and created under the username lock: a second registration, or
    // a first OAuth sign-in, for the same username at the same moment waits,
    // then finds this account instead of creating another.
    await localStrategy.withUsernameLock(username, async () => {
      const existingUser = await localStrategy.findUserByUsername(username);

      // Registering an existing account with its password signs in to it, so a
      // client retrying a registration whose response it never got — or one that
      // failed after the account was written — isn't locked out by its own first
      // attempt. The account as stored is what signs in: the user type and details
      // sent are ignored. Any other password, or an account with none (created
      // through an OAuth provider), means the username is taken.
      if (existingUser) {
        if (!await NexxusAuthStrategy.verifyPassword(password, existingUser.getData().password)) {
          throw new UserAlreadyExistsException('User with this username already exists');
        }

        await localStrategy.sendSessionForExistingUser(res, NexxusAuthStrategy.convertToApiAccount(existingUser.getData()));

        return;
      }

      // The account's first device. Registering is how a client gets a device in
      // the first place, so this is not optional and takes no input — a brand-new
      // account has nothing to reuse and nothing to hint at.
      //
      // Built before the user, so its id is written into `devices` by the same
      // insert, and saved after it: the account is written first (see
      // `NexxusApiDeviceRegistration.buildDevice`), so a failed insert leaves
      // nothing behind.
      const userId = randomUUID();
      const device = NexxusApiDeviceRegistration.buildDevice(appId, userId);

      const user = await localStrategy.createUser({
        id: userId,
        deviceId: device.getValue().id,
        username,
        userType: req.body.userType,
        password,
        authProviders: ['local'],
        details
      });

      await device.save();

      // Finish like a login rather than making the client immediately turn around
      // and authenticate, so a freshly registered client is usable straight away.
      // The device is already decided, so this only issues its tokens and writes
      // the response — the id travels outward from here, and the client hints with
      // it when it later authenticates.
      await localStrategy.sendSession(res, NexxusAuthStrategy.convertToApiAccount(user.getData()), device, { accountCreated: true });
    });
  }

  /**
   * Apply the request's `patches` to the user's own record, in order, as one
   * write that also sets `updatedAt`, and answer with the account as that write
   * left it.
   */
  private async update(req: UserUpdateRequest, res: NexxusApiResponse): Promise<void> {
    const patches = NexxusApiBatch.list(req.body.patches, 'patches');

    NexxusApiBatch.checkSize(patches.length, 'patches');

    const appId = req.headers['nxx-app-id'] as string;
    // Non-null: AppExistsMiddleware is wired on this router.
    const app = NexxusApi.getStoredApp(appId)!;
    const user = req.user!;
    const detailSchema = app.getUserDetailSchema(user.userType);

    if (detailSchema === null) {
      throw new ServerErrorException('User details schema not found for user type');
    }

    const userSchema = NexxusUser.getModelSchema(detailSchema);
    const metadata: NexxusJsonPatchMetadata = { appId, id: user.id, type: 'user' };
    const writes: Array<NexxusJsonPatch> = [];

    for (const [ i, patch ] of patches.entries()) {
      writes.push(await NexxusApiBatch.at(`patches[${i}]`, () => UserRoute.userPatch(patch, metadata, userSchema)));
    }

    // Setting a password is what makes local login possible, so an account
    // without it has to start claiming it.
    if (!user.authProviders.includes('local') && writes.some(write => write.get().path.includes('password'))) {
      writes.push(UserRoute.ownPatch({ op: 'append', path: [ 'authProviders' ], value: [ 'local' ] }, metadata, userSchema));
    }

    writes.push(UserRoute.ownPatch({ op: 'replace', path: [ 'updatedAt' ], value: [ new Date() ] }, metadata, userSchema));

    const stored = (await NexxusApi.database.updateItems(writes, { returnFields: UserRoute.ACCOUNT_FIELDS })).get(user.id);

    // The token outlived the account.
    if (!stored) {
      throw new NotFoundException(`User "${user.id}" no longer exists`);
    }

    res.status(200).json(NexxusAuthStrategy.convertToApiAccount(stored as INexxusUser));
  }

  /**
   * One of the patches a user sends for its own record, as it's written:
   * checked, with each password in it hashed, and validated against the user
   * schema.
   */
  private static async userPatch(
    patch: Record<string, unknown>,
    metadata: NexxusJsonPatchMetadata,
    schema: NexxusModelDef
  ): Promise<NexxusJsonPatch> {
    const { op, path, value } = patch;

    // `path` and `value` are read here, before the NexxusJsonPatch constructor
    // gets a chance to validate them, so this route has to check them itself.
    if (!Array.isArray(path) || !Array.isArray(value) || !path.every(entry => typeof entry === 'string')) {
      throw new InvalidParametersException('Invalid or missing patch data');
    }

    const invalidPaths = path.filter(entry => UserRoute.isForbiddenUpdatePath(entry));

    if (invalidPaths.length > 0) {
      throw new InvalidParametersException(`Invalid patch paths: "${invalidPaths.join(', ')}" cannot be updated`);
    }

    // The value is hashed whole, so only `replace` makes sense: appending one
    // hash to another would leave a password nothing signs in with.
    const passwordAt = path.flatMap((entry, i) => entry === 'password' ? [ i ] : []);

    if (passwordAt.some(i => op !== 'replace' || typeof value[i] !== 'string' || !value[i])) {
      throw new InvalidParametersException('"password" can only be replaced, with a non-empty string');
    }

    const written = [ ...value ];

    for (const i of passwordAt) {
      written[i] = await NexxusAuthStrategy.hashPassword(value[i] as string);
    }

    // Constructed inside the `try`: the constructor rejects a malformed patch (an
    // unknown `op`, `path` and `value` of different lengths), and that is a 400.
    try {
      const jsonPatch = new NexxusJsonPatch({ op, path, value: written, metadata } as NexxusJsonPatchConstructor);

      jsonPatch.validate(schema);

      return jsonPatch;
    } catch (e) {
      if (e instanceof InvalidJsonPatchException) {
        throw new InvalidParametersException(`Invalid JSON Patch: ${e.message}`);
      }

      throw e;
    }
  }

  /** A patch Nexxus writes along with the user's, validated against the user schema. */
  private static ownPatch(
    patch: NexxusJsonPatchOperation,
    metadata: NexxusJsonPatchMetadata,
    schema: NexxusModelDef
  ): NexxusJsonPatch {
    const jsonPatch = new NexxusJsonPatch({ ...patch, metadata });

    jsonPatch.validate(schema);

    return jsonPatch;
  }
}
