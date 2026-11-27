import { NexxusApi } from './Api';
import { InvalidParametersException, NexxusApiException } from './Exceptions';

/**
 * The lists a write request carries: the `items` of a create, an update or a
 * delete, and the `patches` of an update or of `PUT /user`. A request is
 * refused whole: the first item or patch found wrong fails it, and the error
 * names its place in the request, such as `items[2].patches[0]`.
 */
export class NexxusApiBatch {
  /** `maxBatchSize` when the config doesn't set it. */
  private static readonly DEFAULT_MAX_SIZE = 20;

  /**
   * `value` as the list named `where` in the request. Throws
   * `InvalidParametersException` unless it's a non-empty array of objects.
   */
  public static list(value: unknown, where: string): Array<Record<string, unknown>> {
    if (!Array.isArray(value) || value.length === 0) {
      throw new InvalidParametersException(`"${where}" must be a non-empty array`);
    }

    const notObject = value.findIndex(entry => entry === null || typeof entry !== 'object' || Array.isArray(entry));

    if (notObject !== -1) {
      throw new InvalidParametersException(`${where}[${notObject}] must be an object`);
    }

    return value as Array<Record<string, unknown>>;
  }

  /**
   * Throws `InvalidParametersException` when `count` items, or patches, are
   * more than the deployment's `maxBatchSize`.
   */
  public static checkSize(count: number, what: 'items' | 'patches'): void {
    const max = NexxusApi.instance.getConfig().maxBatchSize ?? NexxusApiBatch.DEFAULT_MAX_SIZE;

    if (count > max) {
      throw new InvalidParametersException(`A request takes at most ${max} ${what}, not ${count}`);
    }
  }

  /** Throws `InvalidParametersException` when two items have the same `id`. */
  public static checkDistinctIds(items: Array<{ id: string }>): void {
    const firstAt = new Map<string, number>();

    items.forEach(({ id }, i) => {
      const first = firstAt.get(id);

      if (first !== undefined) {
        throw new InvalidParametersException(`items[${i}]: ID "${id}" is already in items[${first}]`);
      }

      firstAt.set(id, i);
    });
  }

  /**
   * Run `check` on the part of the request at `where`, and return what it
   * returns. An API exception it throws gets `where` in front of its message.
   * `check` may be async: its promise is handled the same way.
   */
  public static at<T>(where: string, check: () => T): T {
    try {
      const result = check();

      if (result instanceof Promise) {
        return result.catch((error: unknown) => {
          throw NexxusApiBatch.placed(where, error);
        }) as T;
      }

      return result;
    } catch (error) {
      throw NexxusApiBatch.placed(where, error);
    }
  }

  /** `error`, with `where` in front of its message when it's an API exception. */
  private static placed(where: string, error: unknown): unknown {
    if (error instanceof NexxusApiException) {
      error.message = `${where}: ${error.message}`;
    }

    return error;
  }
}
