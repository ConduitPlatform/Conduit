import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConduitModel, TYPE } from '@conduitplatform/grpc-sdk';
import { SwaggerParser } from '../Rest/SwaggerParser.js';
import { ZodParser } from './ZodParser.js';

const params = {
  read: {
    fields: { type: [TYPE.String], nullable: true },
    plain: { type: [TYPE.String] },
    name: { type: TYPE.String, nullable: true },
  },
} as unknown as ConduitModel;

describe('nullable params', () => {
  const schema = new ZodParser().buildZodSchema(params);
  const parse = (read: unknown) => {
    const result = schema.safeParse({ read });
    return result.success ? (result.data as any).read : 'refused';
  };

  it('accept null, and keep it apart from an empty or missing value', () => {
    for (const read of [{ fields: null }, { fields: [] }, { fields: ['a'] }, {}]) {
      assert.deepEqual(parse(read), read);
    }
    assert.deepEqual(parse({ name: null }), { name: null });
  });

  it('still check the type, and leave other params as they are', () => {
    assert.equal(parse({ fields: 'a' }), 'refused');
    assert.equal(parse({ fields: [null] }), 'refused');
    assert.equal(parse({ plain: null }), 'refused');
  });

  it('are documented', () => {
    const { properties } = new SwaggerParser().extractTypes('body', params, true) as any;
    const { fields, plain } = properties.read.properties;
    assert.equal(fields.nullable, true);
    assert.equal('nullable' in plain, false);
  });
});
