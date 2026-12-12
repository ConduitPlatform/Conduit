import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  callRejectionMessage,
  isModuleReady,
  resolveHealthStatus,
  ServingStatus,
} from './moduleHealth.ts';

const flags = (registered: boolean, shuttingDown = false) => ({
  registered,
  shuttingDown,
});
const status = (
  service: string,
  f: { registered: boolean; shuttingDown: boolean },
  functionalState: number = ServingStatus.SERVING,
  ownServiceName = 'Authentication',
) => resolveHealthStatus({ service, ownServiceName, functionalState, flags: f });

describe('resolveHealthStatus', () => {
  it('liveness is always SERVING', () => {
    for (const f of [flags(false), flags(true), flags(true, true), flags(false, true)]) {
      assert.equal(
        status('liveness', f, ServingStatus.NOT_SERVING),
        ServingStatus.SERVING,
      );
    }
  });

  it('readiness follows registration and shutdown only', () => {
    assert.equal(status('readiness', flags(false)), ServingStatus.NOT_SERVING);
    assert.equal(status('readiness', flags(true)), ServingStatus.SERVING);
    assert.equal(status('readiness', flags(true, true)), ServingStatus.NOT_SERVING);
  });

  it('readiness ignores the functional (active/peers/config) state', () => {
    assert.equal(
      status('readiness', flags(true), ServingStatus.NOT_SERVING),
      ServingStatus.SERVING,
    );
  });

  it('"" keeps reporting UNKNOWN before registration and the functional state after', () => {
    assert.equal(status('', flags(false)), ServingStatus.UNKNOWN);
    assert.equal(status('', flags(true)), ServingStatus.SERVING);
    assert.equal(
      status('', flags(true), ServingStatus.NOT_SERVING),
      ServingStatus.NOT_SERVING,
    );
  });

  it('"" and the own service name keep the functional state during shutdown', () => {
    assert.equal(status('', flags(true, true)), ServingStatus.SERVING);
    assert.equal(
      status('conduit.Authentication', flags(true, true)),
      ServingStatus.SERVING,
    );
    assert.equal(
      status('', flags(true, true), ServingStatus.NOT_SERVING),
      ServingStatus.NOT_SERVING,
    );
    assert.equal(status('readiness', flags(true, true)), ServingStatus.NOT_SERVING);
    assert.equal(status('liveness', flags(true, true)), ServingStatus.SERVING);
  });

  it('answers the module own service name like ""', () => {
    assert.equal(status('conduit.Authentication', flags(true)), ServingStatus.SERVING);
    assert.equal(status('Authentication', flags(false)), ServingStatus.UNKNOWN);
  });

  it('unknown names stay SERVICE_UNKNOWN', () => {
    assert.equal(status('other', flags(true)), ServingStatus.SERVICE_UNKNOWN);
    assert.equal(status('x.liveness', flags(true)), ServingStatus.SERVICE_UNKNOWN);
    assert.equal(status('other', flags(true, true)), ServingStatus.SERVICE_UNKNOWN);
  });
});

describe('call gating', () => {
  it('isModuleReady needs registration and no shutdown', () => {
    assert.equal(isModuleReady(flags(false)), false);
    assert.equal(isModuleReady(flags(true)), true);
    assert.equal(isModuleReady(flags(true, true)), false);
  });

  it('rejects before registration only, never while ready or shutting down', () => {
    assert.match(callRejectionMessage('storage', flags(false))!, /storage.*starting/);
    assert.equal(callRejectionMessage('storage', flags(true)), undefined);
    // no gating because of shutdown: in-flight and new calls are served until GOAWAY
    assert.equal(callRejectionMessage('storage', flags(true, true)), undefined);
  });
});
