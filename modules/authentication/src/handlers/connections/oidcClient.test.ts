import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { getConduitCode } from '@conduitplatform/grpc-sdk';
import { OidcClient } from './oidcClient.js';
import { GuardedRequest, GuardedResponse } from './guardedFetch.js';
import { DiscoveryDocument } from './discovery.logic.js';
import { JWKS_MAX_AGE_MS } from './jwks.logic.js';

const ISSUER = 'https://b.example/hook/authentication/oidc/acme';
const discoveryBody = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
  response_types_supported: ['code'],
};
const discovery: DiscoveryDocument = {
  issuer: ISSUER,
  authorization_endpoint: discoveryBody.authorization_endpoint,
  token_endpoint: discoveryBody.token_endpoint,
  jwks_uri: discoveryBody.jwks_uri,
  userinfo_endpoint: `${ISSUER}/userinfo`,
};

const json = (body: unknown, status = 200): GuardedResponse => ({
  status,
  headers: {},
  body: JSON.stringify(body),
});

type Handler = (url: string, request?: GuardedRequest) => GuardedResponse;

function clientWith(handler: Handler) {
  const calls: Array<{ url: string; request?: GuardedRequest }> = [];
  const client = new OidcClient(
    async (url, request) => {
      calls.push({ url, request });
      return handler(url, request);
    },
    () => false,
  );
  return { client, calls };
}

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return getConduitCode(e as never);
  }
  return undefined;
}

describe('fetchDiscovery', () => {
  it('fetches the well-known document of the issuer', async () => {
    const { client, calls } = clientWith(() => json(discoveryBody));
    const doc = await client.fetchDiscovery(ISSUER);
    assert.equal(doc.token_endpoint, `${ISSUER}/token`);
    assert.equal(calls[0].url, `${ISSUER}/.well-known/openid-configuration`);
  });

  it('fails on a non-200, an issuer mismatch, bad JSON and transport errors', async () => {
    for (const handler of [
      () => json({}, 404),
      () => json({ ...discoveryBody, issuer: 'https://evil.example' }),
      () => ({ status: 200, headers: {}, body: '<html>' }),
      () => {
        throw new Error('boom');
      },
    ] as Handler[]) {
      const { client } = clientWith(handler);
      assert.equal(await codeOf(client.fetchDiscovery(ISSUER)), 'OAUTH_DISCOVERY_FAILED');
    }
  });

  it('never reports the remote body in the error', async () => {
    const { client } = clientWith(() => ({
      status: 500,
      headers: {},
      body: 'SECRET-DETAILS',
    }));
    await assert.rejects(
      client.fetchDiscovery(ISSUER),
      (e: Error) => !e.message.includes('SECRET'),
    );
  });
});

describe('exchangeCode', () => {
  const params = {
    clientId: 'c id',
    clientSecret: 's:ecret',
    code: 'the-code',
    redirectUri: 'https://a.example/hook/authentication/conduit/p',
    codeVerifier: 'verifier',
  };

  it('authenticates with client_secret_basic by default', async () => {
    const { client, calls } = clientWith(() =>
      json({ id_token: 'x.y.z', access_token: 'at' }),
    );
    const tokens = await client.exchangeCode(discovery, params);
    assert.deepEqual(tokens, { idToken: 'x.y.z', accessToken: 'at' });
    const { request } = calls[0];
    assert.equal(request?.method, 'POST');
    assert.equal(
      request?.headers?.Authorization,
      `Basic ${Buffer.from('c%20id:s%3Aecret').toString('base64')}`,
    );
    const body = new URLSearchParams(request?.body);
    assert.equal(body.get('grant_type'), 'authorization_code');
    assert.equal(body.get('code'), 'the-code');
    assert.equal(body.get('code_verifier'), 'verifier');
    assert.equal(body.get('redirect_uri'), params.redirectUri);
    assert.equal(body.has('client_secret'), false);
  });

  it('uses client_secret_post when only that is supported', async () => {
    const { client, calls } = clientWith(() => json({ id_token: 'a.b.c' }));
    await client.exchangeCode(
      { ...discovery, token_endpoint_auth_methods_supported: ['client_secret_post'] },
      params,
    );
    const body = new URLSearchParams(calls[0].request?.body);
    assert.equal(body.get('client_secret'), 's:ecret');
    assert.equal(body.get('client_id'), 'c id');
    assert.equal(calls[0].request?.headers?.Authorization, undefined);
  });

  it('fails without an id_token or on an error status', async () => {
    for (const handler of [
      () => json({ access_token: 'x' }),
      () => json({ error: 'invalid_grant' }, 400),
    ]) {
      const { client } = clientWith(handler);
      assert.equal(
        await codeOf(client.exchangeCode(discovery, params)),
        'OAUTH_PROVIDER_AUTH_FAILED',
      );
    }
  });

  it('reports transport errors as provider request failures', async () => {
    const { client } = clientWith(() => {
      throw new Error('down');
    });
    assert.equal(
      await codeOf(client.exchangeCode(discovery, params)),
      'OAUTH_PROVIDER_REQUEST_FAILED',
    );
  });
});

describe('fetchUserinfo', () => {
  it('sends the bearer token and returns claims', async () => {
    const { client, calls } = clientWith(() => json({ sub: 's', email: 'a@b.co' }));
    assert.deepEqual(await client.fetchUserinfo(discovery, 'tok'), {
      sub: 's',
      email: 'a@b.co',
    });
    assert.equal(calls[0].request?.headers?.Authorization, 'Bearer tok');
  });

  it('is null on failures and without an endpoint', async () => {
    assert.equal(
      await clientWith(() => json({}, 401)).client.fetchUserinfo(discovery, 't'),
      null,
    );
    assert.equal(
      await clientWith(() => {
        throw new Error('x');
      }).client.fetchUserinfo(discovery, 't'),
      null,
    );
    assert.equal(
      await clientWith(() => json({})).client.fetchUserinfo(
        { ...discovery, userinfo_endpoint: undefined },
        't',
      ),
      null,
    );
  });
});

describe('keyResolver', () => {
  async function keyPair(kid: string) {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: 'RS256' } };
  }
  const sign = (privateKey: CryptoKey, kid: string) =>
    new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid }).sign(privateKey);

  async function resolve(client: OidcClient, token: string) {
    const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
    return client.keyResolver(discovery.jwks_uri)(header, {
      payload: '',
      signature: '',
    } as never);
  }

  it('fetches once and refetches an unknown kid at most every 30 seconds', async () => {
    const first = await keyPair('k1');
    const second = await keyPair('k2');
    let keys = [first.jwk];
    const { client, calls } = clientWith(() => json({ keys }));

    await resolve(client, await sign(first.privateKey, 'k1'));
    await resolve(client, await sign(first.privateKey, 'k1'));
    assert.equal(calls.length, 1);

    // the issuer rotated, but the refetch window is still closed
    keys = [first.jwk, second.jwk];
    await assert.rejects(resolve(client, await sign(second.privateKey, 'k2')));
    assert.equal(calls.length, 1);
  });

  it('refetches an unknown kid once the window has passed', async () => {
    const first = await keyPair('k1');
    const second = await keyPair('k2');
    let keys = [first.jwk];
    const { client, calls } = clientWith(() => json({ keys }));
    await resolve(client, await sign(first.privateKey, 'k1'));
    keys = [first.jwk, second.jwk];
    const realNow = Date.now;
    Date.now = () => realNow() + 31_000;
    try {
      await resolve(client, await sign(second.privateKey, 'k2'));
    } finally {
      Date.now = realNow;
    }
    assert.equal(calls.length, 2);
  });

  it('refetches a cached key after the max age even when the kid is known', async () => {
    const first = await keyPair('k1');
    let keys = [first.jwk];
    const { client, calls } = clientWith(() => json({ keys }));
    await resolve(client, await sign(first.privateKey, 'k1'));
    keys = [];
    const realNow = Date.now;
    Date.now = () => realNow() + JWKS_MAX_AGE_MS + 1;
    try {
      await assert.rejects(resolve(client, await sign(first.privateKey, 'k1')));
    } finally {
      Date.now = realNow;
    }
    assert.equal(calls.length, 2);
  });

  it('keeps serving the old keys when an expired set cannot be refetched', async () => {
    const first = await keyPair('k1');
    let status = 200;
    const { client, calls } = clientWith(() =>
      status === 200 ? json({ keys: [first.jwk] }) : json({}, 500),
    );
    await resolve(client, await sign(first.privateKey, 'k1'));
    status = 500;
    const realNow = Date.now;
    Date.now = () => realNow() + JWKS_MAX_AGE_MS + 1;
    try {
      await resolve(client, await sign(first.privateKey, 'k1'));
      await resolve(client, await sign(first.privateKey, 'k1'));
    } finally {
      Date.now = realNow;
    }
    // the failed attempt counts against the rate limit
    assert.equal(calls.length, 2);
  });

  it('refetches for a token without kid, at most once per window', async () => {
    const first = await keyPair('k1');
    const second = await keyPair('k2');
    let keys = [first.jwk];
    const { client, calls } = clientWith(() => json({ keys }));
    const noKid = (privateKey: CryptoKey) =>
      new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).sign(privateKey);
    await resolve(client, await noKid(first.privateKey));
    keys = [second.jwk];
    await resolve(client, await noKid(first.privateKey));
    assert.equal(calls.length, 1);
    const realNow = Date.now;
    Date.now = () => realNow() + 31_000;
    try {
      await resolve(client, await noKid(second.privateKey));
    } finally {
      Date.now = realNow;
    }
    assert.equal(calls.length, 2);
  });

  it('fails when the key set cannot be fetched', async () => {
    const { client } = clientWith(() => json({}, 500));
    const pair = await keyPair('k1');
    await assert.rejects(resolve(client, await sign(pair.privateKey, 'k1')));
  });
});
