import { afterEach, before, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Histogram, Registry } from 'prom-client';
import { ConduitGrpcSdk, Indexable } from '@conduitplatform/grpc-sdk';
import metrics from '../metrics/index.js';
import { FunctionExecutions, Functions } from '../models/index.js';
import { createMiddlewareFunction } from './utils.js';

before(() => {
  const noop = () => {};
  Object.defineProperty(ConduitGrpcSdk, 'Logger', { value: { log: noop, error: noop } });
});
afterEach(() => mock.restoreAll());

/** Calls a function; `create` stands in for the database. */
function run(functionCode: string, create: (execution: Indexable) => Promise<unknown>) {
  mock.method(FunctionExecutions, 'getInstance', () => ({ create }));
  const func = { _id: 'f1', name: 'hello', functionCode, returns: 'String', inputs: {} };
  const { handler } = createMiddlewareFunction(
    func as unknown as Functions,
    {} as ConduitGrpcSdk,
  );
  return handler({ request: { params: { name: 'World' } } } as any);
}

it('stores the execution of a function', async () => {
  const stored: Indexable[] = [];
  const code = 'res("Hello " + req.params.name)';
  const answer = await run(code, async execution => stored.push(execution));
  assert.deepEqual(answer, { result: 'Hello World' });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].success, true);
  assert.equal(stored[0].serverlessFunction, 'f1');
});

it('answers when the execution cannot be stored', async () => {
  const unhandled: unknown[] = [];
  const track = (error: unknown) => unhandled.push(error);
  process.on('unhandledRejection', track);
  const answer = await run('res("ok")', async () => {
    throw new Error('database is away');
  });
  await new Promise(resolve => setImmediate(resolve));
  process.off('unhandledRejection', track);
  assert.deepEqual(answer, { result: 'ok' });
  assert.deepEqual(unhandled, []);
});

it('measures the execution time per function', async () => {
  const { config } = metrics.functionExecutionTime;
  const registry = new Registry();
  const histogram = new Histogram({ ...config, registers: [registry] } as any);
  histogram.labels({ function_name: 'hello' }).observe(1);
  assert.match(await registry.metrics(), /_count\{function_name="hello"\} 1/);
});
