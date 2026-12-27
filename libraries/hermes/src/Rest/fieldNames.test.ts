import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ConduitModel, TYPE } from '@conduitplatform/grpc-sdk';
import { SwaggerParser } from './SwaggerParser.js';

it('describes a field that is called like what it is part of', () => {
  const fields = {
    title: { type: TYPE.String, required: true },
    body: TYPE.String,
    place: { city: { type: TYPE.String } },
    tags: [TYPE.String],
  } as unknown as ConduitModel;

  const body = new SwaggerParser().extractTypes('body', fields, true) as any;

  assert.deepEqual(Object.keys(body.properties), Object.keys(fields));
  assert.equal(body.type, 'object');
  assert.equal(body.properties.body.type, 'string');
  assert.deepEqual(body.required, ['title']);
});

it('describes an answer that is a schema by a reference', () => {
  assert.deepEqual(new SwaggerParser().extractTypes('User', 'User', false), {
    $ref: '#/components/schemas/User',
  });
});
