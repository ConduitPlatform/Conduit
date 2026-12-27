import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { status } from '@grpc/grpc-js';
import {
  ConduitGrpcSdk,
  grpcStatusToHttp,
  parseErrorPayload,
} from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import {
  checkResponseSize,
  maxResponseBytes,
  ResponseCollector,
  type ResponseSource,
} from '../responseSize.js';

const MIB = 1024 * 1024;
const source: ResponseSource = {
  operation: 'findMany',
  schema: 'Secret',
  caller: 'chat',
  limit: 7,
};

function configure(reads?: unknown) {
  ConfigController.getInstance().config = { reads } as any;
}

/** A document that is so many bytes of JSON. */
const document = (bytes: number) => ({ a: 'x'.repeat(bytes - '{"a":""}'.length) });

function failure(run: () => unknown): any {
  try {
    run();
  } catch (e) {
    return e;
  }
  throw new Error('nothing was thrown');
}

describe('size of a response', () => {
  const warn = jest.spyOn(ConduitGrpcSdk.Logger, 'warn');
  const increment = jest.fn();
  const { Metrics } = ConduitGrpcSdk;

  beforeEach(() => {
    warn.mockReset();
    warn.mockImplementation(() => {});
    increment.mockReset();
    ConduitGrpcSdk.Metrics = { increment } as any;
    configure({ maxResponseBytes: MIB });
  });
  afterAll(() => {
    warn.mockRestore();
    ConduitGrpcSdk.Metrics = Metrics;
  });

  it.each<[unknown, number]>([
    [undefined, 100 * MIB],
    [{}, 100 * MIB],
    [{ maxResponseBytes: null }, 100 * MIB],
    [{ maxResponseBytes: -1 }, 100 * MIB],
    [{ maxResponseBytes: NaN }, 100 * MIB],
    [{ maxResponseBytes: '5000000' }, 100 * MIB],
    [{ maxResponseBytes: 0 }, 0],
    [{ maxResponseBytes: 1 }, MIB],
    [{ maxResponseBytes: 5 * MIB }, 5 * MIB],
    [{ maxResponseBytes: 101 * MIB }, 100 * MIB],
  ])('reads the limit from %j', (reads, expected) => {
    configure(reads);
    expect(maxResponseBytes()).toBe(expected);
  });

  it.each(['json', 'documents'] as const)('keeps %s up to the limit', keep => {
    const full = new ResponseCollector(source, keep);
    full.addAll([document(1000), document(MIB - 1003)]);
    const documents = full.end();
    if (keep === 'json') {
      expect(documents).toEqual([]);
      expect(Buffer.byteLength(full.text())).toBe(MIB);
    } else {
      expect(Buffer.byteLength(JSON.stringify(documents))).toBe(MIB);
    }
    const over = new ResponseCollector(source, keep);
    over.add(document(1000));
    expect(() => over.add(document(MIB - 1002))).toThrow();
  });

  it('counts bytes, not characters', () => {
    const response = new ResponseCollector(source, 'json');
    expect(() => response.add('é'.repeat(MIB / 2))).toThrow();
    expect(
      failure(() => checkResponseSize('é'.repeat(MIB / 2 + 1), source)),
    ).toBeDefined();
  });

  it('writes the same JSON as the array', () => {
    for (const documents of [[], [{ a: 1 }], [{ a: 'é' }, { b: [new Date(0)] }, {}]]) {
      const response = new ResponseCollector(source, 'json');
      response.addAll(documents);
      expect(response.text()).toBe(JSON.stringify(documents));
    }
  });

  it('fails with a client error that names no schema', () => {
    const response = new ResponseCollector(source, 'json');
    for (const error of [
      failure(() => response.add(document(MIB))),
      failure(() => checkResponseSize('x'.repeat(MIB + 1), source)),
    ]) {
      expect(error.code).toBe(status.OUT_OF_RANGE);
      expect(grpcStatusToHttp(error.code).status).toBe(400);
      const { message, conduitCode } = parseErrorPayload(error);
      expect(conduitCode).toBe('RESPONSE_TOO_LARGE');
      expect(message).toMatch(/larger than the 1 MiB limit.*`limit` and `skip`/);
      expect(message).not.toContain('Secret');
    }
    expect(warn.mock.calls[0][0]).toBe(
      'Rejected findMany result on Secret for chat: over 1 MiB after 1 documents, limit 7',
    );
    expect(increment.mock.calls).toEqual(
      [1, 2].map(() => [
        'database_oversized_responses_total',
        1,
        { operation: 'findMany', outcome: 'rejected' },
      ]),
    );
  });

  it('only stops reads that can return more than 1000 documents early', () => {
    const response = new ResponseCollector(source, 'json');
    expect([1, 1000].map(limit => response.readsInBatches(limit))).toEqual([
      false,
      false,
    ]);
    expect([undefined, null, 0, 1001].map(l => response.readsInBatches(l))).toEqual(
      Array(4).fill(true),
    );
    configure({ maxResponseBytes: 0 });
    expect(new ResponseCollector(source, 'json').readsInBatches()).toBe(false);
  });

  it('only logs a large result when it is allowed, or when it must not fail', () => {
    checkResponseSize(undefined, source);
    checkResponseSize('x'.repeat(2 * MIB), source, { reject: false });
    configure({ maxResponseBytes: 0 });
    const response = new ResponseCollector(source, 'json');
    response.add(document(16 * MIB - 2));
    response.end();
    expect(warn).not.toHaveBeenCalled();
    response.add(document(MIB));
    response.end();
    checkResponseSize('x'.repeat(16 * MIB + 1), source);
    expect(warn.mock.calls).toEqual([
      ['Large findMany result on Secret for chat: 2 documents, 17 MiB, limit 7'],
      ['Large findMany result on Secret for chat: 16 MiB, limit 7'],
    ]);
    expect(increment).toHaveBeenLastCalledWith('database_oversized_responses_total', 1, {
      operation: 'findMany',
      outcome: 'warned',
    });
  });
});
