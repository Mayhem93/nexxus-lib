import { describe, it, expect, expectTypeOf } from 'vitest';
import type {
  InferModel,
  NexxusFieldDef,
  NexxusModelDef
} from '@mayhem93/nexxus-core-lib';

/**
 * These check types, so a wrong one is a compile error rather than a failing
 * test: `tsc -p tests` catches it. Vitest doesn't type-check, and only runs the
 * code around them.
 */
describe('Field definition types', () => {
  it('lets a string field list the values it can hold', () => {
    const def: NexxusFieldDef = { type: 'string', enum: [ 'draft', 'published' ] };

    expect(def).toEqual({ type: 'string', enum: [ 'draft', 'published' ] });
  });

  it('gives no other kind of field an enum', () => {
    const defs: NexxusFieldDef[] = [
      // @ts-expect-error only a string field has an enum
      { type: 'int', enum: [ 'a' ] },
      // @ts-expect-error only a string field has an enum
      { type: 'float', enum: [ 'a' ] },
      // @ts-expect-error only a string field has an enum
      { type: 'boolean', enum: [ 'a' ] },
      // @ts-expect-error only a string field has an enum
      { type: 'date', enum: [ 'a' ] },
      // @ts-expect-error an array of strings doesn't have one either
      { type: 'array', arrayType: 'string', enum: [ 'a' ] },
      {
        type: 'object',
        properties: {
          // @ts-expect-error nor does a field inside an object
          flag: { type: 'boolean', enum: [ 'a' ] },
        },
      },
    ];

    expect(defs).toHaveLength(6);
  });

  it('gives a field\'s enum only once the field is known to be a string', () => {
    const enumOf = (def: NexxusFieldDef): readonly string[] | undefined => (def.type === 'string' ? def.enum : undefined);
    // @ts-expect-error `enum` isn't on every kind of field
    const unchecked = (def: NexxusFieldDef): unknown => def.enum;

    expect(enumOf({ type: 'string', enum: [ 'a' ] })).toEqual([ 'a' ]);
    expect(enumOf({ type: 'int' })).toBeUndefined();
    expect(unchecked({ type: 'string', enum: [ 'a' ] })).toEqual([ 'a' ]);
  });

  it('types a string field with an enum as one of its values', () => {
    const schema = {
      status: { type: 'string', required: true, enum: [ 'draft', 'published' ] },
      title:  { type: 'string', required: true },
    } as const satisfies NexxusModelDef;

    expectTypeOf<InferModel<typeof schema>['status']>().toEqualTypeOf<'draft' | 'published'>();
    expectTypeOf<InferModel<typeof schema>['title']>().toEqualTypeOf<string>();
  });
});
