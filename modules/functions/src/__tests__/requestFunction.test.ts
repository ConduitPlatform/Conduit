import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import metricsSchema from '../metrics/index.js';
import { assertKnownTypes } from '../controllers/definition.utils.js';
import { createRequestOrWebhookFunction } from '../controllers/utils.js';
import { FunctionExecutions, type Functions } from '../models/index.js';

const originalGetInstance = FunctionExecutions.getInstance;
const originalMetrics = ConduitGrpcSdk.Metrics;

const build = (overrides: object) =>
  createRequestOrWebhookFunction(
    {
      _id: 'fn1',
      name: 'sum',
      functionType: 'request',
      functionCode: 'res({ sum: 42, other: 1 });',
      timeout: 5_000,
      inputs: { method: 'GET' },
      ...overrides,
    } as unknown as Functions,
    {} as ConduitGrpcSdk,
  ) as any;

const answer = (overrides: object) => build(overrides).handler({ request: {} });

describe('request functions', () => {
  beforeEach(() => {
    FunctionExecutions.getInstance = (() => ({
      create: async () => ({}),
    })) as unknown as typeof FunctionExecutions.getInstance;
  });
  afterEach(() => {
    FunctionExecutions.getInstance = originalGetInstance;
    ConduitGrpcSdk.Metrics = originalMetrics;
  });

  it('answer while metrics are collected', async () => {
    const { Histogram } = createRequire(
      import.meta.resolve('@conduitplatform/module-tools'),
    )('prom-client');
    const { config } = metricsSchema.functionExecutionTime;
    const histogram = new Histogram({ ...config, registers: [] });
    ConduitGrpcSdk.Metrics = {
      increment: () => {},
      observe: (metric: string, value: number, labels: object) => {
        assert.equal(metric, config.name);
        histogram.labels(labels).observe(value);
      },
    } as any;
    assert.deepEqual(await answer({ returns: { sum: 'Number' } }), { sum: 42 });
    const { values } = await histogram.get();
    assert.equal(values.at(-1).value, 1);
    assert.deepEqual(values.at(-1).labels, { function_name: 'sum' });
  });

  it('answer when the metrics fail', async () => {
    const fail = () => {
      throw new Error('no metrics');
    };
    ConduitGrpcSdk.Metrics = { increment: fail, observe: fail } as any;
    assert.deepEqual(await answer({ returns: { sum: 'Number' } }), { sum: 42 });
  });

  it('answer everything when they do not define what they return', async () => {
    for (const returns of [undefined, null, {}, 'String']) {
      // the answer was made in another context
      const { result } = structuredClone(await answer({ returns }));
      assert.deepEqual(result, { sum: 42, other: 1 });
    }
  });

  it('understand the parameters and return values of older admin panels', async () => {
    const list = (name: string, type: string, more = {}) => [
      { required: false, isArray: false, params: { name, type }, ...more },
    ];
    const { input, returnType } = build({
      inputs: {
        method: 'POST',
        queryParams: list('when', 'date', { required: true }),
        bodyParams: list('ids', 'objectId', { isArray: true }),
        urlParams: [{ params: { name: 'id', type: 'string' } }],
      },
      returns: { name: 'sum', type: 'number' },
    });
    assert.deepEqual(input.queryParams, { when: { type: 'Date', required: true } });
    assert.deepEqual(input.bodyParams, { ids: { type: ['ObjectId'], required: false } });
    assert.deepEqual(input.urlParams, { id: { type: 'String', required: false } });
    assert.equal(input.path, '/sum/:id');
    assert.deepEqual(returnType.fields, { sum: 'Number' });
    assert.deepEqual(await answer({ returns: { name: 'sum', type: 'number' } }), {
      sum: 42,
    });
  });

  it('leave definitions of the documented form as they are, and empty ones out', () => {
    const queryParams = { a: 'Number', b: { type: 'String', required: true } };
    const returns = { name: 'String', type: 'String' };
    const { input, returnType } = build({
      inputs: { method: 'GET', queryParams, bodyParams: [], urlParams: {} },
      returns,
    });
    assert.deepEqual(input.queryParams, queryParams);
    assert.equal(input.bodyParams, undefined);
    assert.equal(input.urlParams, undefined);
    assert.equal(input.path, '/sum');
    assert.deepEqual(returnType.fields, returns);
  });

  it('cannot be saved with a type that does not exist', async () => {
    const check = (definition: object) =>
      assertKnownTypes(definition as Partial<Functions>, async () => ['User']);
    for (const definition of [
      {},
      { returns: 'User' },
      { returns: { name: 'ok', type: 'string' } }, // older admin panels
      { returns: { type: 'String', list: [{ of: { type: ['User'] }, any: 'Object' }] } },
      { returns: { owner: { type: 'Relation', model: 'User' } } },
      { inputs: { queryParams: { a: { type: 'Number', required: true } } } },
    ]) {
      await check(definition);
    }
    for (const [definition, message] of [
      [{ returns: 'Usr' }, "Unknown type 'Usr' of 'returns'"],
      [{ returns: { x: 'Strng' } }, "Unknown type 'Strng' of 'x'"],
      [{ returns: { a: [{ b: { type: ['string'] } }] } }, "'string' of 'a.b'"],
      [{ returns: { a: { type: 'Relation', model: 'Usr' } } }, "'Usr' of 'a'"],
      [{ inputs: { bodyParams: { b: 'Nmber' } } }, "'Nmber' of 'b'"],
    ] as const) {
      await assert.rejects(check(definition), (err: any) => {
        assert.equal(err.conduitCode, 'FUNCTION_TYPE_UNKNOWN');
        assert.ok(err.message.includes(message), err.message);
        return true;
      });
    }
  });
});
