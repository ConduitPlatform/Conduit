import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  findManyRequest,
  findOneRequest,
  processQuery,
  queryRequest,
  updateManyRequest,
  updateRequest,
} from './requests.js';
import { setLogger } from '../../utilities/GrpcSdkContext.js';

const original = process.env.CONDUIT_STRICT_QUERY_VALUES;
let warnings: string[] = [];

beforeEach(() => {
  warnings = [];
  setLogger({ ...console, warn: (m: string) => warnings.push(m) } as any);
});

afterEach(() => {
  if (original === undefined) delete process.env.CONDUIT_STRICT_QUERY_VALUES;
  else process.env.CONDUIT_STRICT_QUERY_VALUES = original;
});

// Warnings are deduplicated per path and call site, so each test uses its own paths.
describe('processQuery', () => {
  it('serialises plain queries and keeps null values', () => {
    assert.equal(
      processQuery({ a: 1, b: { $in: [1, 2] } } as any, 'readFilter'),
      '{"a":1,"b":{"$in":[1,2]}}',
    );
    assert.equal(processQuery({ a: null } as any, 'writeFilter'), '{"a":null}');
  });

  it('does not check documents', () => {
    assert.equal(processQuery({ a: undefined, b: 1 } as any), '{"b":1}');
    assert.equal(processQuery({ a: undefined, b: 1 } as any, 'document'), '{"b":1}');
    assert.deepEqual(warnings, []);
  });

  describe('read filters', () => {
    it('warns with the path and drops an undefined value by default', () => {
      assert.equal(
        processQuery({ warnPath: undefined, b: 1 } as any, 'readFilter'),
        '{"b":1}',
      );
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /Filter for warnPath contains an undefined value/);
    });

    it('warns once per call site and path', () => {
      for (let i = 0; i < 3; i++) processQuery({ once: undefined } as any, 'readFilter');
      assert.equal(warnings.length, 1);
      processQuery({ onceOther: undefined } as any, 'readFilter');
      assert.equal(warnings.length, 2);
    });

    it('reports a nested path inside an array', () => {
      processQuery({ nested: { $in: [undefined] } } as any, 'readFilter');
      assert.match(warnings[0], /nested\.\$in\.0.*undefined value/);
    });

    it('checks every entry of a query array', () => {
      processQuery([{ a: 1 }, { listed: undefined }] as any, 'readFilter');
      assert.match(warnings[0], /Filter for 1\.listed/);
    });
  });

  describe('write filters', () => {
    it('reject an undefined value, including nested ones', () => {
      assert.throws(
        () => processQuery({ a: undefined } as any, 'writeFilter'),
        /Filter for a contains an undefined value/,
      );
      assert.throws(
        () => processQuery({ a: { $in: [undefined] } } as any, 'writeFilter'),
        /a\.\$in\.0.*undefined value/,
      );
      assert.deepEqual(warnings, []);
    });
  });

  it('rejects an undefined value in a read filter when strict query values are enabled', () => {
    process.env.CONDUIT_STRICT_QUERY_VALUES = 'true';
    assert.throws(
      () => processQuery({ a: undefined } as any, 'readFilter'),
      /contains an undefined value/,
    );
  });
});

describe('request builders', () => {
  it('drops undefined values from find filters and warns', () => {
    assert.equal(
      findOneRequest('S', { findOne: undefined, b: 1 } as any).query,
      '{"b":1}',
    );
    assert.equal(
      findManyRequest('S', { findMany: undefined, b: 1 } as any).query,
      '{"b":1}',
    );
    assert.equal(warnings.length, 2);
  });

  it('rejects undefined values in delete filters but not in create payloads', () => {
    assert.throws(
      () => queryRequest('S', { a: undefined } as any, undefined, 'writeFilter'),
      /undefined value/,
    );
    assert.equal(queryRequest('S', { a: undefined, b: 1 } as any).query, '{"b":1}');
  });

  it('treats count filters as read filters', () => {
    assert.equal(
      queryRequest('S', { count: undefined, b: 1 } as any, undefined, 'readFilter').query,
      '{"b":1}',
    );
    assert.equal(warnings.length, 1);
  });

  it('rejects undefined values in update filters but not in update documents', () => {
    assert.throws(
      () => updateManyRequest('S', { a: undefined } as any, { $set: { b: 1 } } as any),
      /undefined value/,
    );
    const request = updateManyRequest(
      'S',
      { a: 1 } as any,
      { b: undefined, c: 2 } as any,
    );
    assert.equal(request.query, '{"c":2}');
    assert.equal(request.filterQuery, '{"a":1}');
    assert.equal(
      updateRequest('S', 'id1', { b: undefined, c: 2 } as any).query,
      '{"c":2}',
    );
  });
});
