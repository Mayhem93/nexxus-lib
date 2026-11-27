import { type NexxusApiRequest } from './Api';
import { InvalidParametersException } from './Exceptions';

import { NexxusRequestOrigin } from '@mayhem93/nexxus-core-lib';
import { NexxusDevice } from '@mayhem93/nexxus-redis';

import { randomUUID } from 'node:crypto';

/**
 * Where a request comes from: the device its token names, and the connection
 * its `nxx-connection-id` header names.
 */
export class NexxusApiRequestOrigin {
  /**
   * Give a write request its id, also set on `req.requestId`, and return the
   * origin its messages carry. Throws when `nxx-connection-id` isn't a
   * connection id.
   */
  public static create(req: NexxusApiRequest): NexxusRequestOrigin {
    const connectionId = NexxusApiRequestOrigin.connectionId(req);

    req.requestId = randomUUID();

    return new NexxusRequestOrigin(req.requestId, req.deviceId, connectionId);
  }

  /**
   * The connection the `nxx-connection-id` header names, or null without the
   * header. Throws when it isn't a connection id. The connection is looked up on
   * the token's own device, so a client can only name its own device's
   * connections.
   */
  public static connectionId(req: NexxusApiRequest): string | null {
    const connectionId = req.headers['nxx-connection-id'];

    if (connectionId === undefined) {
      return null;
    }

    if (typeof connectionId !== 'string' || !NexxusDevice.isValidConnectionId(connectionId)) {
      throw new InvalidParametersException('Invalid nxx-connection-id header');
    }

    return connectionId;
  }
}
