import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getConduitCode,
  GrpcError,
  ParsedRouterRequest,
} from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import {
  OAuthAuthorizationCode,
  OAuthAuthorizationRequest,
  OAuthClient,
  OAuthConsent,
  OAuthGrant,
  OAuthRefreshTokenHistory,
  RealmMembership,
  RealmSettings,
  Team,
  User,
} from '../../models/index.js';
import { createFakeDatabase, Doc } from '../../utils/fakeDatabase.testutil.js';
import { ensureOidcSigning } from '../../utils/oidcSigningKeys.logic.js';
import { emptySigning } from '../../utils/signingKeys.logic.js';
import { defaultRealmSettings, invalidateRealmCache } from '../../utils/realm.js';
import { revokeUserGrants } from '../../utils/oauthGrants.js';
import { OidcAuthorizeHandlers } from './authorize.js';
import { OidcRequestHandlers } from './requests.js';
import { OidcRevokeHandlers } from './revoke.js';
import { OidcTokenHandlers } from './token.js';
import { OidcUserInfoHandlers } from './userinfo.js';
import { resetCleanupThrottle } from './store.js';
import { s256Challenge } from './pkce.logic.js';
import { sha256Hex } from './tokens.logic.js';
import { verifyOidcJwt } from './issuer.js';

const { table, tables, database } = createFakeDatabase();
[
  OAuthAuthorizationCode,
  OAuthAuthorizationRequest,
  OAuthClient,
  OAuthConsent,
  OAuthGrant,
  OAuthRefreshTokenHistory,
  RealmMembership,
  RealmSettings,
  Team,
  User,
].forEach(model => model.getInstance(database));

const authorize = new OidcAuthorizeHandlers();
const requests = new OidcRequestHandlers();
const token = new OidcTokenHandlers();
const userinfo = new OidcUserInfoHandlers();
const revoke = new OidcRevokeHandlers();

const GLOBAL_ISSUER = 'https://conduit.example/hook/authentication/oidc';
const REALM_ISSUER = `${GLOBAL_ISSUER}/acme`;
const REALM_ID = 'a'.repeat(24);
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = s256Challenge(VERIFIER);
const REDIRECT = 'https://app.example/cb';
const SECRET = 'client-secret';
const signing = ensureOidcSigning(emptySigning());

type CallInput = {
  params?: Doc;
  headers?: Doc;
  cookies?: Doc;
  context?: Doc;
};

function call({ params = {}, headers = {}, cookies = {}, context = {} }: CallInput = {}) {
  return {
    request: { params, headers, cookies, context },
  } as unknown as ParsedRouterRequest;
}

const basic = (id = 'client1', secret = SECRET) =>
  ({
    authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
  }) as Doc;

function sessionContext(user: Doc, overrides: Doc = {}) {
  return {
    user,
    realm: null,
    sessionId: 'sess1',
    jwtPayload: {
      authorized: true,
      atm: Math.floor(Date.now() / 1000) - 5,
      amr: ['pwd'],
    },
    ...overrides,
  };
}

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return e instanceof GrpcError ? getConduitCode(e) : undefined;
  }
  return undefined;
}

type HandlerResponse = Doc;
const body = (res: HandlerResponse) => JSON.parse(res.result);
const urlOf = (res: HandlerResponse) => new URL(res.redirect);

function setConfig(oauthServer: Doc = {}, teams: Doc = { enabled: false }) {
  ConfigController.getInstance().config = {
    teams,
    oauthServer: {
      enabled: true,
      issuer: GLOBAL_ISSUER,
      loginUrl: 'https://login.example/signin',
      consentMode: 'once',
      allowedScopes: ['openid', 'profile', 'email', 'offline_access'],
      accessTokenLifetime: 600,
      refreshTokenLifetime: 3600,
      offlineAccess: true,
      allowGuests: false,
      signing,
      ...oauthServer,
    },
  };
}

function seedUser(overrides: Doc = {}) {
  const user = {
    _id: 'user1',
    email: 'ann@example.com',
    username: 'ann',
    isVerified: true,
    active: true,
    hasTwoFA: false,
    ...overrides,
  };
  table('User').push(user);
  return user;
}

function seedClient(overrides: Doc = {}) {
  const client = {
    _id: 'client-internal',
    clientId: 'client1',
    realm: null,
    clientType: 'confidential',
    tokenEndpointAuthMethod: 'client_secret_basic',
    clientSecretHash: sha256Hex(SECRET),
    name: 'Demo app',
    logo: null,
    redirectUris: [REDIRECT],
    allowedScopes: ['openid', 'profile', 'email', 'offline_access'],
    firstParty: false,
    disabled: false,
    ...overrides,
  };
  table('OAuthClient').push(client);
  return client;
}

function authorizeParams(overrides: Doc = {}) {
  return {
    response_type: 'code',
    client_id: 'client1',
    redirect_uri: REDIRECT,
    scope: 'openid email offline_access',
    state: 'st4te',
    nonce: 'n0nce',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    ...overrides,
  };
}

/** authorize -> complete -> resume; returns what the client receives at its redirect uri. */
async function login(
  user: Doc,
  options: { params?: Doc; realm?: string | null; consent?: string; context?: Doc } = {},
) {
  const realm = options.realm ?? null;
  const started = (await authorize.authorize(
    call({ params: authorizeParams(options.params) }),
    realm,
  )) as Doc;
  const loginUrl = urlOf(started);
  const requestId = loginUrl.searchParams.get('oauth_request')!;
  const cookie = started.setCookies[0];
  const completed = (await requests.completeRequest(
    call({
      params: { id: requestId, consent: options.consent ?? 'granted' },
      context: sessionContext(user, {
        realm: realm ? REALM_ID : null,
        ...options.context,
      }),
    }),
  )) as Doc;
  const resumed = (await authorize.resume(
    call({
      params: { request: requestId },
      cookies: { [cookie.name]: cookie.value },
    }),
    realm,
  )) as Doc;
  return { started, requestId, cookie, completed, resumed };
}

async function redeem(code: string, overrides: Doc = {}, headers: Doc = basic()) {
  return token.token(
    call({
      params: {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
        ...overrides,
      },
      headers,
    }),
    null,
  ) as Promise<Doc>;
}

async function issueTokens(user = seedUser()) {
  const { resumed } = await login(user);
  const code = urlOf(resumed).searchParams.get('code')!;
  const res = await redeem(code);
  assert.equal(res.statusCode, 200);
  return { code, tokens: body(res) };
}

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
  invalidateRealmCache();
  resetCleanupThrottle();
  setConfig();
});

describe('authorize', () => {
  it('stores the request, sets a scoped binding cookie and redirects to the login url', async () => {
    seedClient();
    const res = (await authorize.authorize(
      call({ params: authorizeParams() }),
      null,
    )) as Doc;
    const url = urlOf(res);
    assert.equal(`${url.origin}${url.pathname}`, 'https://login.example/signin');
    const id = url.searchParams.get('oauth_request')!;
    assert.ok(id.length >= 40);
    const stored = table('OAuthAuthorizationRequest')[0];
    assert.equal(stored.requestId, id);
    assert.equal(stored.status, 'pending');
    assert.deepEqual(stored.scope, ['openid', 'email', 'offline_access']);
    const [cookie] = res.setCookies;
    assert.ok(cookie.name.startsWith('cnd_oidc_'));
    assert.equal(stored.browserBindingHash, sha256Hex(cookie.value));
    assert.notEqual(stored.browserBindingHash, cookie.value);
    assert.deepEqual(cookie.options, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 600_000,
      path: '/hook/authentication/oidc',
    });
  });

  it('does not redirect for an unknown client or an unregistered redirect uri', async () => {
    seedClient();
    for (const params of [
      authorizeParams({ client_id: 'nope' }),
      authorizeParams({ redirect_uri: 'https://evil.example/cb' }),
      authorizeParams({ redirect_uri: undefined }),
    ]) {
      const res = (await authorize.authorize(call({ params }), null)) as Doc;
      assert.equal(res.redirect, undefined);
      assert.equal(res.statusCode, 400);
      assert.equal(body(res).error, 'invalid_request');
    }
    assert.equal(table('OAuthAuthorizationRequest').length, 0);
  });

  it('does not serve a client of another issuer or a disabled client', async () => {
    seedClient({ realm: REALM_ID });
    seedClient({ _id: 'c2', clientId: 'client2', disabled: true });
    for (const client_id of ['client1', 'client2']) {
      const res = (await authorize.authorize(
        call({ params: authorizeParams({ client_id }) }),
        null,
      )) as Doc;
      assert.equal(res.statusCode, 400);
    }
  });

  it('redirects protocol errors to the client with state and iss', async () => {
    seedClient();
    for (const [override, error] of [
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ request: 'jwt' }, 'request_not_supported'],
      [{ request_uri: 'https://x.example/r' }, 'request_uri_not_supported'],
      [{ scope: 'email' }, 'invalid_scope'],
      [{ prompt: 'none' }, 'login_required'],
    ] as [Doc, string][]) {
      const res = (await authorize.authorize(
        call({ params: authorizeParams(override) }),
        null,
      )) as Doc;
      const url = urlOf(res);
      assert.equal(`${url.origin}${url.pathname}`, REDIRECT);
      assert.equal(url.searchParams.get('error'), error);
      assert.equal(url.searchParams.get('state'), 'st4te');
      assert.equal(url.searchParams.get('iss'), GLOBAL_ISSUER);
    }
    assert.equal(table('OAuthAuthorizationRequest').length, 0);
  });

  it('cleans up expired requests and codes on insert', async () => {
    seedClient();
    const past = new Date(Date.now() - 1000);
    table('OAuthAuthorizationRequest').push({ requestId: 'old', expiresAt: past });
    table('OAuthAuthorizationCode').push({ codeHash: 'old', expiresAt: past });
    await authorize.authorize(call({ params: authorizeParams() }), null);
    assert.equal(table('OAuthAuthorizationRequest').length, 1);
    assert.equal(table('OAuthAuthorizationCode').length, 0);
  });
});

describe('login app routes', () => {
  async function pendingRequest(params: Doc = {}) {
    const res = (await authorize.authorize(
      call({ params: authorizeParams(params) }),
      null,
    )) as Doc;
    return urlOf(res).searchParams.get('oauth_request')!;
  }

  it('describes the request for the consent screen', async () => {
    seedClient({ logo: 'https://app.example/logo.png' });
    const user = seedUser();
    const id = await pendingRequest();
    const res = (await requests.getRequest(
      call({ params: { id }, context: sessionContext(user) }),
    )) as Doc;
    assert.equal(res.id, id);
    assert.deepEqual(res.client, {
      name: 'Demo app',
      logo: 'https://app.example/logo.png',
      clientId: 'client1',
      firstParty: false,
    });
    assert.deepEqual(res.scopes, ['openid', 'email', 'offline_access']);
    assert.equal(res.issuer, GLOBAL_ISSUER);
    assert.equal(res.realm, null);
    assert.equal(res.consentRequired, true);
    assert.deepEqual(res.prompt, []);
    assert.equal(res.maxAge, null);
  });

  it('exposes prompt and max_age so the login app can force a fresh sign-in', async () => {
    seedClient();
    const user = seedUser();
    const id = await pendingRequest({ prompt: 'login', max_age: '1' });
    const res = (await requests.getRequest(
      call({ params: { id }, context: sessionContext(user) }),
    )) as Doc;
    assert.deepEqual(res.prompt, ['login']);
    assert.equal(res.maxAge, 1);
  });

  it('reports no consent needed for a first-party client in skipFirstParty mode', async () => {
    setConfig({ consentMode: 'skipFirstParty' });
    seedClient({ firstParty: true });
    const user = seedUser();
    const id = await pendingRequest();
    const res = (await requests.getRequest(
      call({ params: { id }, context: sessionContext(user) }),
    )) as Doc;
    assert.equal(res.consentRequired, false);
  });

  it('reports no consent needed when a stored consent covers the scopes (once)', async () => {
    seedClient();
    const user = seedUser();
    table('OAuthConsent').push({
      user: 'user1',
      client: 'client-internal',
      scopes: ['openid', 'email', 'offline_access'],
    });
    const id = await pendingRequest();
    const res = (await requests.getRequest(
      call({ params: { id }, context: sessionContext(user) }),
    )) as Doc;
    assert.equal(res.consentRequired, false);
  });

  it('refuses unknown, expired and already completed requests', async () => {
    seedClient();
    const user = seedUser();
    const context = sessionContext(user);
    assert.equal(
      await codeOf(requests.getRequest(call({ params: { id: 'nope' }, context }))),
      'OAUTH_REQUEST_NOT_FOUND',
    );
    const id = await pendingRequest();
    table('OAuthAuthorizationRequest')[0].expiresAt = new Date(Date.now() - 1);
    assert.equal(
      await codeOf(
        requests.completeRequest(call({ params: { id, consent: 'granted' }, context })),
      ),
      'OAUTH_REQUEST_NOT_FOUND',
    );
    table('OAuthAuthorizationRequest')[0].expiresAt = new Date(Date.now() + 60_000);
    await requests.completeRequest(call({ params: { id, consent: 'granted' }, context }));
    assert.equal(
      await codeOf(
        requests.completeRequest(call({ params: { id, consent: 'granted' }, context })),
      ),
      'OAUTH_REQUEST_NOT_FOUND',
    );
    assert.equal(
      await codeOf(requests.getRequest(call({ params: { id }, context }))),
      'OAUTH_REQUEST_NOT_FOUND',
    );
  });

  it('requires an explicit consent decision when consent is required', async () => {
    seedClient();
    const user = seedUser();
    const id = await pendingRequest();
    assert.equal(
      await codeOf(
        requests.completeRequest(call({ params: { id }, context: sessionContext(user) })),
      ),
      'OAUTH_CONSENT_REQUIRED',
    );
    assert.equal(table('OAuthAuthorizationRequest')[0].status, 'pending');
  });

  it('refuses a session of another realm than the issuer', async () => {
    seedClient();
    const user = seedUser();
    const id = await pendingRequest();
    assert.equal(
      await codeOf(
        requests.completeRequest(
          call({
            params: { id, consent: 'granted' },
            context: sessionContext(user, { realm: REALM_ID }),
          }),
        ),
      ),
      'OAUTH_REQUEST_REALM_MISMATCH',
    );
  });

  it('refuses a user with a home realm at the global issuer, and blocked users', async () => {
    seedClient();
    const homed = seedUser({ _id: 'user2', homeRealm: REALM_ID });
    const id = await pendingRequest();
    assert.equal(
      await codeOf(
        requests.completeRequest(
          call({ params: { id, consent: 'granted' }, context: sessionContext(homed) }),
        ),
      ),
      'REALM_ACCESS_DENIED',
    );
    const blocked = seedUser({ _id: 'user3', active: false });
    assert.ok(
      await codeOf(
        requests.completeRequest(
          call({ params: { id, consent: 'granted' }, context: sessionContext(blocked) }),
        ),
      ),
    );
    assert.equal(table('OAuthAuthorizationRequest')[0].status, 'pending');
  });

  it('turns a login older than max_age into login_required', async () => {
    seedClient();
    const user = seedUser();
    const { resumed } = await login(user, {
      params: { max_age: '60' },
      context: {
        jwtPayload: {
          authorized: true,
          atm: Math.floor(Date.now() / 1000) - 3600,
          amr: ['pwd'],
        },
      },
    });
    const url = urlOf(resumed);
    assert.equal(url.searchParams.get('error'), 'login_required');
    assert.equal(url.searchParams.get('state'), 'st4te');
    assert.equal(table('OAuthAuthorizationCode').length, 0);
  });

  it('turns a denial into access_denied', async () => {
    seedClient();
    const user = seedUser();
    const { resumed } = await login(user, { consent: 'denied' });
    assert.equal(urlOf(resumed).searchParams.get('error'), 'access_denied');
    assert.equal(table('OAuthAuthorizationCode').length, 0);
    assert.equal(table('OAuthConsent').length, 0);
  });
});

describe('resume', () => {
  it('mints a hashed single-use code and records the consent', async () => {
    seedClient();
    const user = seedUser();
    const { resumed, requestId } = await login(user);
    const url = urlOf(resumed);
    assert.equal(`${url.origin}${url.pathname}`, REDIRECT);
    assert.equal(url.searchParams.get('state'), 'st4te');
    assert.equal(url.searchParams.get('iss'), GLOBAL_ISSUER);
    const code = url.searchParams.get('code')!;
    const stored = table('OAuthAuthorizationCode')[0];
    assert.equal(stored.codeHash, sha256Hex(code));
    assert.notEqual(stored.codeHash, code);
    assert.equal(stored.user, 'user1');
    assert.equal(stored.nonce, 'n0nce');
    assert.equal(stored.sid, 'sess1');
    assert.ok(stored.expiresAt.getTime() - Date.now() <= 60_000);
    assert.equal(table('OAuthConsent').length, 1);
    assert.deepEqual(table('OAuthConsent')[0].scopes, [
      'openid',
      'email',
      'offline_access',
    ]);
    assert.equal(resumed.removeCookies.length, 1);
    assert.equal(table('OAuthAuthorizationRequest')[0].status, 'consumed');

    const replay = (await authorize.resume(
      call({ params: { request: requestId } }),
      null,
    )) as Doc;
    assert.equal(replay.statusCode, 400);
  });

  it('refuses a browser without the binding cookie', async () => {
    seedClient();
    const user = seedUser();
    const started = (await authorize.authorize(
      call({ params: authorizeParams() }),
      null,
    )) as Doc;
    const requestId = urlOf(started).searchParams.get('oauth_request')!;
    await requests.completeRequest(
      call({
        params: { id: requestId, consent: 'granted' },
        context: sessionContext(user),
      }),
    );
    const cookie = started.setCookies[0];
    for (const cookies of [{}, { [cookie.name]: 'wrong' }]) {
      const res = (await authorize.resume(
        call({ params: { request: requestId }, cookies }),
        null,
      )) as Doc;
      assert.equal(urlOf(res).searchParams.get('error'), 'invalid_request');
    }
    assert.equal(table('OAuthAuthorizationCode').length, 0);
    assert.equal(table('OAuthAuthorizationRequest')[0].status, 'completed');
    const ok = (await authorize.resume(
      call({ params: { request: requestId }, cookies: { [cookie.name]: cookie.value } }),
      null,
    )) as Doc;
    assert.ok(urlOf(ok).searchParams.get('code'));
  });

  it('does not resume an uncompleted, unknown or foreign request', async () => {
    seedClient();
    const started = (await authorize.authorize(
      call({ params: authorizeParams() }),
      null,
    )) as Doc;
    const requestId = urlOf(started).searchParams.get('oauth_request')!;
    const cookie = started.setCookies[0];
    const pending = (await authorize.resume(
      call({ params: { request: requestId }, cookies: { [cookie.name]: cookie.value } }),
      null,
    )) as Doc;
    assert.equal(urlOf(pending).searchParams.get('error'), 'invalid_request');
    const unknown = (await authorize.resume(
      call({ params: { request: 'nope' } }),
      null,
    )) as Doc;
    assert.equal(unknown.statusCode, 400);
    table('OAuthAuthorizationRequest')[0].issuer = 'https://other.example/oidc';
    const foreign = (await authorize.resume(
      call({ params: { request: requestId }, cookies: { [cookie.name]: cookie.value } }),
      null,
    )) as Doc;
    assert.equal(foreign.statusCode, 400);
  });
});

describe('token: authorization_code', () => {
  it('issues access token, id token and refresh token', async () => {
    seedClient();
    const { code, tokens } = await issueTokens();
    assert.equal(tokens.token_type, 'Bearer');
    assert.equal(tokens.expires_in, 600);
    assert.equal(tokens.scope, 'openid email offline_access');
    assert.ok(tokens.refresh_token);

    const access = await verifyOidcJwt(tokens.access_token, {
      issuer: GLOBAL_ISSUER,
      audience: GLOBAL_ISSUER,
      typ: 'at+jwt',
    });
    assert.equal(access.payload.sub, 'user1');
    assert.equal(access.payload.client_id, 'client1');
    assert.equal(access.payload.scope, 'openid email offline_access');
    const id = await verifyOidcJwt(tokens.id_token, {
      issuer: GLOBAL_ISSUER,
      audience: 'client1',
    });
    assert.equal(id.payload.nonce, 'n0nce');
    assert.equal(id.payload.azp, 'client1');
    assert.equal(id.payload.email, 'ann@example.com');
    assert.equal(id.payload.email_verified, true);
    assert.deepEqual(id.payload.amr, ['pwd']);
    assert.equal(typeof id.payload.auth_time, 'number');
    assert.equal('membership' in id.payload, false);

    const grant = table('OAuthGrant')[0];
    assert.equal(grant.refreshTokenHash, sha256Hex(tokens.refresh_token));
    assert.equal(grant.sid, 'sess1');
    assert.equal(grant.client, 'client-internal');
    assert.ok(grant.familyId);
    assert.ok(grant.absoluteExpiresAt.getTime() - Date.now() > 3_000_000);
    assert.equal(table('OAuthAuthorizationCode')[0].usedAt instanceof Date, true);
    assert.ok(code);
  });

  it('sets no-store headers and 200', async () => {
    seedClient();
    const { resumed } = await login(seedUser());
    const response = await redeem(urlOf(resumed).searchParams.get('code')!);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.equal(response.headers.Pragma, 'no-cache');
  });

  it('issues no refresh token without offline_access', async () => {
    seedClient();
    const { resumed } = await login(seedUser(), { params: { scope: 'openid' } });
    const response = await redeem(urlOf(resumed).searchParams.get('code')!);
    const tokens = body(response);
    assert.equal(tokens.refresh_token, undefined);
    assert.equal(tokens.scope, 'openid');
    const grant = table('OAuthGrant')[0];
    assert.equal(grant.refreshTokenHash, undefined);
    assert.ok(grant.absoluteExpiresAt.getTime() - Date.now() <= 600_000);
  });

  it('redeems a code once: a replay revokes the grant and fails', async () => {
    seedClient();
    const { code, tokens } = await issueTokens();
    const replay = await redeem(code);
    assert.equal(replay.statusCode, 400);
    assert.equal(body(replay).error, 'invalid_grant');
    assert.ok(table('OAuthGrant')[0].revokedAt);
    const refreshed = (await token.token(
      call({
        params: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token },
        headers: basic(),
      }),
      null,
    )) as Doc;
    assert.equal(body(refreshed).error, 'invalid_grant');
    const info = (await userinfo.userinfo(
      call({ headers: { authorization: `Bearer ${tokens.access_token}` } }),
      null,
    )) as Doc;
    assert.equal(info.statusCode, 401);
  });

  it('rejects a wrong redirect_uri, verifier, client or unknown code', async () => {
    seedClient();
    seedClient({
      _id: 'c2',
      clientId: 'client2',
      clientSecretHash: sha256Hex('other'),
    });
    const user = seedUser();
    for (const [overrides, headers] of [
      [{ redirect_uri: 'https://app.example/other' }, basic()],
      [{ code_verifier: 'w'.repeat(64) }, basic()],
      [{ code_verifier: 'short' }, basic()],
      [{}, basic('client2', 'other')],
    ] as [Doc, Doc][]) {
      const { resumed } = await login(user);
      const response = await redeem(
        urlOf(resumed).searchParams.get('code')!,
        overrides,
        headers,
      );
      assert.equal(response.statusCode, 400);
      assert.equal(body(response).error, 'invalid_grant');
    }
    assert.equal(body(await redeem('unknown-code')).error, 'invalid_grant');
    assert.equal(table('OAuthGrant').length, 0);
  });

  it('lets a client with requirePkce off redeem a code without PKCE', async () => {
    seedClient({ requirePkce: false });
    const user = seedUser();
    const noPkce = { code_challenge: undefined, code_challenge_method: undefined };
    const plain = await login(user, { params: noPkce });
    const plainCode = urlOf(plain.resumed).searchParams.get('code')!;
    assert.equal(table('OAuthAuthorizationCode')[0].codeChallenge, undefined);
    // a verifier for a code issued without a challenge is refused (downgrade)
    assert.equal(body(await redeem(plainCode)).error, 'invalid_grant');
    assert.equal((await redeem(plainCode, { code_verifier: undefined })).statusCode, 200);

    // a challenge the client does send is still enforced
    const withPkce = await login(user);
    const pkceCode = urlOf(withPkce.resumed).searchParams.get('code')!;
    assert.equal(
      body(await redeem(pkceCode, { code_verifier: undefined })).error,
      'invalid_request',
    );
    assert.equal((await redeem(pkceCode)).statusCode, 200);
  });

  it('refuses a code without PKCE once the client requires it again', async () => {
    const client = seedClient({ requirePkce: false });
    const { resumed } = await login(seedUser(), {
      params: { code_challenge: undefined, code_challenge_method: undefined },
    });
    (client as Doc).requirePkce = true;
    const response = await redeem(urlOf(resumed).searchParams.get('code')!, {
      code_verifier: undefined,
    });
    assert.equal(body(response).error, 'invalid_grant');
  });

  it('refuses a code without PKCE for a public client despite requirePkce off', async () => {
    const client = seedClient({ requirePkce: false });
    const { resumed } = await login(seedUser(), {
      params: { code_challenge: undefined, code_challenge_method: undefined },
    });
    Object.assign(client, {
      clientType: 'public',
      tokenEndpointAuthMethod: 'none',
      clientSecretHash: undefined,
    });
    const response = await redeem(
      urlOf(resumed).searchParams.get('code')!,
      { code_verifier: undefined, client_id: 'client1' },
      {},
    );
    assert.equal(body(response).error, 'invalid_grant');
  });

  it('does not burn the code on a wrong redirect_uri, verifier or client', async () => {
    seedClient();
    seedClient({
      _id: 'c2',
      clientId: 'client2',
      clientSecretHash: sha256Hex('other'),
    });
    const { resumed } = await login(seedUser());
    const code = urlOf(resumed).searchParams.get('code')!;
    await redeem(code, { redirect_uri: 'https://app.example/other' });
    await redeem(code, { code_verifier: 'w'.repeat(64) });
    await redeem(code, {}, basic('client2', 'other'));
    assert.equal(table('OAuthAuthorizationCode')[0].usedAt, undefined);
    assert.equal((await redeem(code)).statusCode, 200);
    assert.equal(table('OAuthGrant').length, 1);
  });

  it('revokes the grant when a used code is replayed after it expired', async () => {
    seedClient();
    const { resumed } = await login(seedUser());
    const code = urlOf(resumed).searchParams.get('code')!;
    assert.equal((await redeem(code)).statusCode, 200);
    table('OAuthAuthorizationCode')[0].expiresAt = new Date(Date.now() - 1000);
    resetCleanupThrottle();
    await login(seedUser({ _id: 'user2' }));
    assert.equal(body(await redeem(code)).error, 'invalid_grant');
    assert.ok(table('OAuthGrant')[0].revokedAt);
  });

  it('keeps used codes through the cleanup for a day, drops unused expired ones', async () => {
    const past = new Date(Date.now() - 1000);
    const day = 24 * 3600_000;
    table('OAuthAuthorizationCode').push(
      { _id: 'a', codeHash: 'a', expiresAt: past },
      { _id: 'b', codeHash: 'b', expiresAt: past, usedAt: new Date(Date.now() - 1000) },
      {
        _id: 'c',
        codeHash: 'c',
        expiresAt: past,
        usedAt: new Date(Date.now() - day - 1000),
      },
    );
    const { cleanupExpired } = await import('./store.js');
    await cleanupExpired();
    assert.deepEqual(
      table('OAuthAuthorizationCode').map(c => c._id),
      ['b'],
    );
  });

  it('rejects an expired code', async () => {
    seedClient();
    const { resumed } = await login(seedUser());
    table('OAuthAuthorizationCode')[0].expiresAt = new Date(Date.now() - 1);
    const response = await redeem(urlOf(resumed).searchParams.get('code')!);
    assert.equal(body(response).error, 'invalid_grant');
  });

  it('fails when the user was blocked after the login', async () => {
    seedClient();
    const user = seedUser();
    const { resumed } = await login(user);
    table('User')[0].active = false;
    const response = await redeem(urlOf(resumed).searchParams.get('code')!);
    assert.equal(body(response).error, 'invalid_grant');
  });
});

describe('token: client authentication and grant types', () => {
  it('answers 401 invalid_client with a Basic challenge for a wrong secret', async () => {
    seedClient();
    const response = (await token.token(
      call({
        params: { grant_type: 'authorization_code' },
        headers: basic('client1', 'wrong'),
      }),
      null,
    )) as Doc;
    assert.equal(response.statusCode, 401);
    assert.equal(body(response).error, 'invalid_client');
    assert.match(response.headers['WWW-Authenticate'], /^Basic/);
  });

  it('supports client_secret_post and public clients with PKCE', async () => {
    seedClient({ tokenEndpointAuthMethod: 'client_secret_post' });
    seedClient({
      _id: 'pub',
      clientId: 'pub1',
      clientType: 'public',
      tokenEndpointAuthMethod: 'none',
      clientSecretHash: undefined,
    });
    const user = seedUser();
    const first = await login(user);
    const post = (await token.token(
      call({
        params: {
          grant_type: 'authorization_code',
          code: urlOf(first.resumed).searchParams.get('code'),
          redirect_uri: REDIRECT,
          code_verifier: VERIFIER,
          client_id: 'client1',
          client_secret: SECRET,
        },
      }),
      null,
    )) as Doc;
    assert.equal(post.statusCode, 200);

    const second = await login(user, { params: { client_id: 'pub1' } });
    const pub = (await token.token(
      call({
        params: {
          grant_type: 'authorization_code',
          code: urlOf(second.resumed).searchParams.get('code'),
          redirect_uri: REDIRECT,
          code_verifier: VERIFIER,
          client_id: 'pub1',
        },
      }),
      null,
    )) as Doc;
    assert.equal(pub.statusCode, 200);
  });

  it('rejects a disabled client and unsupported or missing grant types', async () => {
    seedClient({ disabled: true });
    const disabled = (await token.token(
      call({ params: { grant_type: 'authorization_code' }, headers: basic() }),
      null,
    )) as Doc;
    assert.equal(disabled.statusCode, 401);
    tables.OAuthClient = [];
    seedClient();
    const unsupported = (await token.token(
      call({ params: { grant_type: 'password' }, headers: basic() }),
      null,
    )) as Doc;
    assert.equal(body(unsupported).error, 'unsupported_grant_type');
    const missing = (await token.token(
      call({ params: {}, headers: basic() }),
      null,
    )) as Doc;
    assert.equal(body(missing).error, 'invalid_request');
  });
});

describe('token: refresh_token', () => {
  const refresh = (refreshToken: string, extra: Doc = {}) =>
    token.token(
      call({
        params: { grant_type: 'refresh_token', refresh_token: refreshToken, ...extra },
        headers: basic(),
      }),
      null,
    ) as Promise<Doc>;

  it('rotates the refresh token and keeps the grant', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    const response = await refresh(tokens.refresh_token);
    assert.equal(response.statusCode, 200);
    const next = body(response);
    assert.notEqual(next.refresh_token, tokens.refresh_token);
    assert.ok(next.id_token);
    assert.equal(table('OAuthGrant').length, 1);
    const grant = table('OAuthGrant')[0];
    assert.equal(grant.refreshTokenHash, sha256Hex(next.refresh_token));
    assert.equal(grant.previousRefreshTokenHash, sha256Hex(tokens.refresh_token));
    const id = await verifyOidcJwt(next.id_token, {
      issuer: GLOBAL_ISSUER,
      audience: 'client1',
    });
    assert.equal('nonce' in id.payload, false);
    assert.deepEqual(id.payload.amr, ['pwd']);
    assert.equal((await refresh(next.refresh_token)).statusCode, 200);
  });

  it('only narrows scopes', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    const wider = await refresh(tokens.refresh_token, { scope: 'openid profile' });
    assert.equal(body(wider).error, 'invalid_scope');
    const narrower = await refresh(tokens.refresh_token, { scope: 'openid' });
    assert.equal(body(narrower).scope, 'openid');
  });

  it('answers a replay inside the grace window with an access token only', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    const first = body(await refresh(tokens.refresh_token));
    const hashBefore = table('OAuthGrant')[0].refreshTokenHash;
    const concurrent = await refresh(tokens.refresh_token);
    assert.equal(concurrent.statusCode, 200);
    const second = body(concurrent);
    assert.ok(second.access_token);
    assert.ok(second.id_token);
    assert.equal(second.refresh_token, undefined);
    assert.equal(table('OAuthGrant')[0].refreshTokenHash, hashBefore);
    assert.equal(table('OAuthGrant')[0].revokedAt, undefined);
    // the successor the first request got keeps working
    assert.equal((await refresh(first.refresh_token)).statusCode, 200);
  });

  it('revokes the family when a token retired two rotations ago is presented', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    const second = body(await refresh(tokens.refresh_token));
    const third = body(await refresh(second.refresh_token));
    assert.equal(table('OAuthRefreshTokenHistory').length, 1);
    assert.equal(
      table('OAuthRefreshTokenHistory')[0].hash,
      sha256Hex(tokens.refresh_token),
    );
    assert.equal(body(await refresh(tokens.refresh_token)).error, 'invalid_grant');
    assert.ok(table('OAuthGrant')[0].revokedAt);
    assert.equal(body(await refresh(third.refresh_token)).error, 'invalid_grant');
  });

  it('does not let another client revoke a family with a retired token', async () => {
    seedClient();
    seedClient({
      _id: 'c2',
      clientId: 'client2',
      clientSecretHash: sha256Hex('other'),
    });
    const { tokens } = await issueTokens();
    const second = body(await refresh(tokens.refresh_token));
    await refresh(second.refresh_token);
    const other = (await token.token(
      call({
        params: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token },
        headers: basic('client2', 'other'),
      }),
      null,
    )) as Doc;
    assert.equal(body(other).error, 'invalid_grant');
    assert.equal(table('OAuthGrant')[0].revokedAt, undefined);
  });

  it('revokes the grant when offline access was switched off', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    setConfig({ offlineAccess: false });
    assert.equal(body(await refresh(tokens.refresh_token)).error, 'invalid_grant');
    assert.ok(table('OAuthGrant')[0].revokedAt);
  });

  it('revokes the grant when the client lost offline_access', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    table('OAuthClient')[0].allowedScopes = ['openid', 'email'];
    assert.equal(body(await refresh(tokens.refresh_token)).error, 'invalid_grant');
    assert.ok(table('OAuthGrant')[0].revokedAt);
  });

  it('drops scopes the server no longer allows', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    setConfig({ allowedScopes: ['openid', 'offline_access'] });
    const response = body(await refresh(tokens.refresh_token));
    assert.equal(response.scope, 'openid offline_access');
  });

  it('revokes the whole family when a rotated token is replayed after the grace window', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    const next = body(await refresh(tokens.refresh_token));
    table('OAuthGrant')[0].rotatedAt = new Date(Date.now() - 11_000);
    const replay = await refresh(tokens.refresh_token);
    assert.equal(body(replay).error, 'invalid_grant');
    assert.ok(table('OAuthGrant')[0].revokedAt);
    assert.equal(body(await refresh(next.refresh_token)).error, 'invalid_grant');
  });

  it('rejects unknown tokens, other clients and expired grants', async () => {
    seedClient();
    seedClient({
      _id: 'c2',
      clientId: 'client2',
      clientSecretHash: sha256Hex('other'),
    });
    const { tokens } = await issueTokens();
    assert.equal(body(await refresh('nope')).error, 'invalid_grant');
    const other = (await token.token(
      call({
        params: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token },
        headers: basic('client2', 'other'),
      }),
      null,
    )) as Doc;
    assert.equal(body(other).error, 'invalid_grant');
    table('OAuthGrant')[0].absoluteExpiresAt = new Date(Date.now() - 1);
    assert.equal(body(await refresh(tokens.refresh_token)).error, 'invalid_grant');
  });

  it('re-checks the user and the client on every refresh', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    table('User')[0].active = false;
    assert.equal(body(await refresh(tokens.refresh_token)).error, 'invalid_grant');
    assert.ok(table('OAuthGrant')[0].revokedAt);

    tables.OAuthGrant = [];
    table('User')[0].active = true;
    const again = await issueTokens(table('User')[0] as ReturnType<typeof seedUser>);
    table('OAuthClient')[0].disabled = true;
    const response = await refresh(again.tokens.refresh_token);
    assert.equal(response.statusCode, 401);
  });

  it('revokes a global grant when the user moved into a home realm', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    table('User')[0].homeRealm = REALM_ID;
    assert.equal(body(await refresh(tokens.refresh_token)).error, 'invalid_grant');
  });

  it('is cut off by the revocation cascade', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    assert.equal(await revokeUserGrants('user1'), 1);
    assert.equal(body(await refresh(tokens.refresh_token)).error, 'invalid_grant');
  });
});

describe('userinfo', () => {
  const info = (headers: Doc, params: Doc = {}) =>
    userinfo.userinfo(call({ headers, params }), null) as Promise<Doc>;

  it('returns the claims the scopes allow', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    const response = await info({ authorization: `Bearer ${tokens.access_token}` });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(body(response), {
      sub: 'user1',
      email: 'ann@example.com',
      email_verified: true,
    });
    const viaBody = await info({}, { access_token: tokens.access_token });
    assert.equal(body(viaBody).sub, 'user1');
  });

  it('does not take the token from the query string of a GET', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    const response = (await userinfo.userinfo(
      call({ params: { access_token: tokens.access_token } }),
      null,
      false,
    )) as Doc;
    assert.equal(response.statusCode, 401);
  });

  it('challenges a missing token and rejects invalid ones with 401 invalid_token', async () => {
    seedClient();
    const missing = await info({});
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.headers['WWW-Authenticate'], 'Bearer');
    const bad = await info({ authorization: 'Bearer not-a-jwt' });
    assert.equal(bad.statusCode, 401);
    assert.match(bad.headers['WWW-Authenticate'], /^Bearer error="invalid_token"/);
  });

  it('rejects an id token, a token of another issuer and a revoked grant', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    assert.equal(
      (await info({ authorization: `Bearer ${tokens.id_token}` })).statusCode,
      401,
    );
    table('OAuthGrant')[0].revokedAt = new Date();
    assert.equal(
      (await info({ authorization: `Bearer ${tokens.access_token}` })).statusCode,
      401,
    );
    table('OAuthGrant')[0].revokedAt = undefined;
    setConfig({ issuer: 'https://other.example/hook/authentication/oidc' });
    assert.equal(
      (await info({ authorization: `Bearer ${tokens.access_token}` })).statusCode,
      401,
    );
  });

  it('rejects the token once the user is blocked', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    table('User')[0].active = false;
    assert.equal(
      (await info({ authorization: `Bearer ${tokens.access_token}` })).statusCode,
      401,
    );
  });
});

describe('revoke', () => {
  const revokeCall = (params: Doc, headers: Doc = basic()) =>
    revoke.revoke(call({ params, headers }), null) as Promise<Doc>;

  it('revokes the grant of a refresh token', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    const response = await revokeCall({ token: tokens.refresh_token });
    assert.equal(response.statusCode, 200);
    assert.ok(table('OAuthGrant')[0].revokedAt);
  });

  it('answers 200 for an unknown token and leaves the grant', async () => {
    seedClient();
    await issueTokens();
    assert.equal((await revokeCall({ token: 'unknown' })).statusCode, 200);
    assert.equal(table('OAuthGrant')[0].revokedAt, undefined);
  });

  it('revokes the grant of an access token of the client', async () => {
    seedClient();
    const { tokens } = await issueTokens();
    assert.equal((await revokeCall({ token: tokens.access_token })).statusCode, 200);
    assert.ok(table('OAuthGrant')[0].revokedAt);
  });

  it('ignores an access token of another client', async () => {
    seedClient();
    seedClient({
      _id: 'c2',
      clientId: 'client2',
      clientSecretHash: sha256Hex('other'),
    });
    const { tokens } = await issueTokens();
    const response = await revokeCall(
      { token: tokens.access_token },
      basic('client2', 'other'),
    );
    assert.equal(response.statusCode, 200);
    assert.equal(table('OAuthGrant')[0].revokedAt, undefined);
  });

  it('does not let another client revoke the grant, and requires client authentication', async () => {
    seedClient();
    seedClient({
      _id: 'c2',
      clientId: 'client2',
      clientSecretHash: sha256Hex('other'),
    });
    const { tokens } = await issueTokens();
    assert.equal(
      (await revokeCall({ token: tokens.refresh_token }, basic('client2', 'other')))
        .statusCode,
      200,
    );
    assert.equal(table('OAuthGrant')[0].revokedAt, undefined);
    const unauthenticated = await revokeCall(
      { token: tokens.refresh_token },
      basic('client1', 'bad'),
    );
    assert.equal(unauthenticated.statusCode, 401);
    assert.equal((await revokeCall({}, basic())).statusCode, 400);
  });
});

describe('realm issuer', () => {
  function seedRealm(oauthServer: Doc = {}, policies: Doc = {}) {
    table('Team').push({ _id: REALM_ID, realm: { enabled: true, slug: 'acme' } });
    const defaults = defaultRealmSettings();
    table('RealmSettings').push({
      ...defaults,
      team: REALM_ID,
      active: true,
      policies: { ...defaults.policies, ...policies },
      oauthServer: {
        enabled: true,
        issuer: REALM_ISSUER,
        loginUrl: 'https://login.example/acme',
        consentMode: 'once',
        allowedScopes: ['openid', 'profile', 'email', 'offline_access'],
        accessTokenLifetime: 600,
        refreshTokenLifetime: 3600,
        offlineAccess: true,
        allowGuests: false,
        ...oauthServer,
      },
    });
    setConfig({ enabled: false }, { enabled: true, realms: { enabled: true } });
  }

  it('runs the whole flow for a home member and emits the membership claim', async () => {
    seedRealm();
    seedClient({ realm: REALM_ID });
    const user = seedUser({ homeRealm: REALM_ID });
    const { started, resumed } = await login(user, { realm: 'acme' });
    assert.equal(urlOf(started).searchParams.get('oauth_request')!.length > 0, true);
    assert.equal(started.setCookies[0].options.path, '/hook/authentication/oidc/acme');
    const url = urlOf(resumed);
    assert.equal(url.searchParams.get('iss'), REALM_ISSUER);
    const response = (await token.token(
      call({
        params: {
          grant_type: 'authorization_code',
          code: url.searchParams.get('code'),
          redirect_uri: REDIRECT,
          code_verifier: VERIFIER,
        },
        headers: basic(),
      }),
      'acme',
    )) as Doc;
    assert.equal(response.statusCode, 200);
    const tokens = body(response);
    const id = await verifyOidcJwt(tokens.id_token, {
      issuer: REALM_ISSUER,
      audience: 'client1',
    });
    assert.equal(id.payload.membership, 'home');
    assert.equal(table('OAuthGrant')[0].realm, REALM_ID);
    const info = (await userinfo.userinfo(
      call({ headers: { authorization: `Bearer ${tokens.access_token}` } }),
      'acme',
    )) as Doc;
    assert.equal(body(info).membership, 'home');
    // the realm token is not valid at the global issuer
    setConfig({ enabled: true });
    const crossed = (await userinfo.userinfo(
      call({ headers: { authorization: `Bearer ${tokens.access_token}` } }),
      null,
    )) as Doc;
    assert.equal(crossed.statusCode, 401);
  });

  it('keeps clients of the global issuer out of a realm and vice versa', async () => {
    seedRealm();
    seedClient();
    const res = (await authorize.authorize(
      call({ params: authorizeParams() }),
      'acme',
    )) as Doc;
    assert.equal(res.statusCode, 400);
  });

  it('refuses non-members, accepts guests only with allowGuests and enforces policies', async () => {
    seedRealm();
    seedClient({ realm: REALM_ID });
    const outsider = seedUser({ homeRealm: 'b'.repeat(24) });
    const started = (await authorize.authorize(
      call({ params: authorizeParams() }),
      'acme',
    )) as Doc;
    const id = urlOf(started).searchParams.get('oauth_request')!;
    const complete = (user: Doc) =>
      codeOf(
        requests.completeRequest(
          call({
            params: { id, consent: 'granted' },
            context: sessionContext(user, { realm: REALM_ID }),
          }),
        ),
      );
    assert.equal(await complete(outsider), 'REALM_ACCESS_DENIED');
    table('RealmMembership').push({
      user: 'user1',
      realm: REALM_ID,
      membershipType: 'guest',
    });
    assert.equal(await complete(outsider), 'GUESTS_NOT_ALLOWED');
    tables.RealmSettings = [];
    tables.Team = [];
    invalidateRealmCache();
    seedRealm({ allowGuests: true }, { requireVerifiedEmail: true });
    assert.equal(
      await complete({ ...outsider, isVerified: false }),
      'REALM_ACCESS_DENIED',
    );
    assert.equal(await complete(outsider), undefined);
  });

  it('is dark when the realm turned its server off', async () => {
    seedRealm({ enabled: false });
    seedClient({ realm: REALM_ID });
    assert.equal(
      await codeOf(authorize.authorize(call({ params: authorizeParams() }), 'acme')),
      'OAUTH_SERVER_NOT_ENABLED',
    );
  });
});
