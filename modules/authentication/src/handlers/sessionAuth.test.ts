import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RefreshToken } from '../models/index.js';
import { createFakeDatabase } from '../utils/fakeDatabase.testutil.js';
import { getSessionAuthContext } from './sessionAuth.js';

const { table, database } = createFakeDatabase();
RefreshToken.getInstance(database);

describe('getSessionAuthContext', () => {
  it('reads the claims of the token', async () => {
    const auth = await getSessionAuthContext({
      jwtPayload: { atm: 1234, amr: ['pwd'], iat: 9999 },
      sessionId: 'x',
    });
    assert.deepEqual(auth, { authTime: 1234, amr: ['pwd'] });
  });

  it('falls back to the refresh row of the session', async () => {
    table('RefreshToken').push({
      _id: 'row1',
      issuedAt: new Date(5_000_000),
      authTime: new Date(4_000_000),
      amr: ['oauth'],
    } as never);
    const auth = await getSessionAuthContext({
      jwtPayload: { iat: 9999 },
      sessionId: 'row1',
    });
    assert.deepEqual(auth, { authTime: 4000, amr: ['oauth'] });
  });

  it('uses the token issue time when nothing else is known', async () => {
    const auth = await getSessionAuthContext({
      jwtPayload: { iat: 4242 },
      sessionId: '0b8c9d2e-3f4a-4b5c-8d6e-7f8091a2b3c4',
    });
    assert.deepEqual(auth, { authTime: 4242, amr: [] });
  });
});
