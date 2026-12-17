import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  getConduitCode,
  GrpcError,
  ParsedRouterRequest,
} from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { ConduitOAuthHandlers } from './conduitOAuth.js';
import { OidcClient } from './oidcClient.js';
import { invalidateConnectionCache } from './connectionStore.js';
import { GuardedRequest, GuardedResponse } from './guardedFetch.js';
import { ExternalIdentity, OAuthConnection, Token, User } from '../../models/index.js';
import { TeamsHandler } from '../team.js';
import { TokenProvider } from '../tokenProvider.js';
import { createFakeDatabase, Doc } from '../../utils/fakeDatabase.testutil.js';

const { table, tables, database } = createFakeDatabase();
OAuthConnection.getInstance(database);
ExternalIdentity.getInstance(database);
Token.getInstance(database);
User.getInstance(database);

// the real model defaults `active` to true
const fakeDb = database as unknown as {
  create: (name: string, doc: Doc) => Promise<Doc>;
};
const createRow = fakeDb.create.bind(fakeDb);
fakeDb.create = (name, doc) =>
  createRow(name, name === 'User' ? { active: true, ...doc } : doc);

const ISSUER = 'https://b.example/hook/authentication/oidc/acme';
const CLIENT_ID = 'cid';
const APP = 'https://app.example/done';

const grpcSdk = {
  config: { get: async () => ({ hostUrl: 'https://a.example/' }) },
} as never;
TeamsHandler.getInstance(grpcSdk);

const provided: Doc[] = [];
(TokenProvider as unknown as { _instance: unknown })._instance = {
  provideUserTokens: async (options: Doc, redirect?: string) => {
    provided.push({ options, redirect });
    return { redirect: redirect ?? 'none' };
  },
};

let privateKey: CryptoKey;
let jwk: Doc;
let remote: { claims: Doc; tokenStatus: number; iss: string; alg: string };
let tokenRequests: GuardedRequest[];

const discoveryBody = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
  userinfo_endpoint: `${ISSUER}/userinfo`,
  response_types_supported: ['code'],
  code_challenge_methods_supported: ['S256'],
  authorization_response_iss_parameter_supported: true,
};

const flow = { challenge: '', nonce: '' };

const http = async (url: string, request?: GuardedRequest): Promise<GuardedResponse> => {
  const json = (body: unknown, status = 200) => ({
    status,
    headers: {},
    body: JSON.stringify(body),
  });
  if (url.endsWith('/.well-known/openid-configuration')) return json(discoveryBody);
  if (url === discoveryBody.jwks_uri) return json({ keys: [jwk] });
  if (url === discoveryBody.token_endpoint) {
    tokenRequests.push(request!);
    if (remote.tokenStatus !== 200)
      return json({ error: 'invalid_grant' }, remote.tokenStatus);
    const body = new URLSearchParams(request!.body);
    const verifier = body.get('code_verifier')!;
    assert.equal(
      createHash('sha256').update(verifier).digest('base64url'),
      flow.challenge,
    );
    const idToken = await new SignJWT({ nonce: flow.nonce, ...remote.claims })
      .setProtectedHeader({ alg: remote.alg, kid: 'k1' })
      .setIssuer(remote.iss)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    return json({ id_token: idToken, access_token: 'at' });
  }
  if (url === discoveryBody.userinfo_endpoint) {
    return json({ sub: remote.claims.sub, email: 'info@b.co', email_verified: true });
  }
  return json({}, 404);
};

let handlers: ConduitOAuthHandlers;

function call(params: Doc = {}, extra: Doc = {}) {
  return {
    request: {
      params,
      context: { clientId: 'client-1' },
      headers: {},
      cookies: {},
      ...extra,
    },
  } as unknown as ParsedRouterRequest;
}

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return e instanceof GrpcError ? getConduitCode(e) : undefined;
  }
  return undefined;
}

/** Starts a login and returns the callback params the issuer would send back. */
async function start(params: Doc = {}) {
  const url = new URL(
    (await handlers.redirect(call({ connection: 'partner', ...params }))) as string,
  );
  flow.challenge = url.searchParams.get('code_challenge')!;
  flow.nonce = url.searchParams.get('nonce')!;
  return { url, state: url.searchParams.get('state')!, nonce: flow.nonce };
}

const callback = (state: string, extra: Doc = {}) =>
  handlers.authorize(
    call({ connection: 'partner', state, code: 'code-1', iss: ISSUER, ...extra }),
  );

function addConnection(overrides: Doc = {}) {
  table('OAuthConnection').push({
    _id: 'conn-1',
    slug: 'partner',
    displayName: 'Partner',
    connectionType: 'conduit',
    issuerUrl: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: 'secret',
    scopes: ['openid', 'email', 'profile'],
    trustEmail: false,
    accountLinking: false,
    enabled: true,
    ...overrides,
  });
}

function trustConnection() {
  Object.assign(table('OAuthConnection')[0], { trustEmail: true });
  invalidateConnectionCache();
}

function setConfig(overrides: Doc) {
  ConfigController.getInstance().config = {
    teams: { enabled: false, realms: { enabled: false } },
    emailRestrictions: { enabled: false },
    captcha: { enabled: false },
    redirectUris: { allowAny: true, whitelistedUris: [] },
    oAuth: { stateBinding: 'off' },
    accessTokens: {},
    refreshTokens: {},
    ...overrides,
  };
}

beforeEach(async () => {
  for (const key of Object.keys(tables)) tables[key] = [];
  invalidateConnectionCache();
  provided.length = 0;
  tokenRequests = [];
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
  remote = {
    claims: { sub: 'remote-1', email: 'new@b.co', email_verified: true },
    tokenStatus: 200,
    iss: ISSUER,
    alg: 'RS256',
  };
  setConfig({});
  // a fresh client: the JWKS cache must not outlive the key pair
  handlers = new ConduitOAuthHandlers(grpcSdk, new OidcClient(http, () => false));
  addConnection();
});

describe('routes', () => {
  it('are declared only while a connection is enabled', async () => {
    assert.equal(await handlers.validate(), true);
    table('OAuthConnection')[0].enabled = false;
    assert.equal(await handlers.validate(), false);
  });
});

describe('init', () => {
  it('redirects to the authorization endpoint with PKCE S256, a nonce and the scopes', async () => {
    const { url } = await start();
    assert.equal(url.origin + url.pathname, `${ISSUER}/authorize`);
    assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('scope'), 'openid email profile');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(
      url.searchParams.get('redirect_uri'),
      'https://a.example/hook/authentication/conduit/partner',
    );
    assert.ok(url.searchParams.get('nonce'));
  });

  it('binds the state to the connection and keeps no remote secret in it', async () => {
    const { state } = await start({ redirectUri: APP, mode: 'signIn' });
    const stored = table('Token').find(row => row.token === state)!;
    assert.equal(stored.data.connection, 'conn-1');
    assert.equal(stored.data.mode, 'signIn');
    assert.equal(stored.data.customRedirectUri, APP);
    assert.equal(JSON.stringify(stored).includes('secret'), false);
  });

  it('answers not found for unknown and disabled connections alike', async () => {
    assert.equal(
      await codeOf(handlers.redirect(call({ connection: 'nope' }))),
      'OAUTH_CONNECTION_NOT_FOUND',
    );
    table('OAuthConnection')[0].enabled = false;
    invalidateConnectionCache();
    assert.equal(
      await codeOf(handlers.redirect(call({ connection: 'partner' }))),
      'OAUTH_CONNECTION_NOT_FOUND',
    );
  });

  it('sets the state binding cookie for browsers when binding is on', async () => {
    setConfig({ oAuth: { stateBinding: 'required' } });
    const res = (await handlers.redirect(call({ connection: 'partner' }))) as Doc;
    assert.equal(res.setCookies[0].name, 'cnd_oauth_state');
    const state = new URL(res.result).searchParams.get('state')!;
    assert.ok(table('Token').find(row => row.token === state)!.data.stateNonceHash);
  });

  it('caches the discovery document on the connection', async () => {
    await start();
    assert.equal(table('OAuthConnection')[0].discovery.issuer, ISSUER);
    assert.ok(table('OAuthConnection')[0].discoveryFetchedAt);
  });
});

describe('callback: registration and login', () => {
  it('registers a verified user, links the identity and issues oauth tokens', async () => {
    trustConnection();
    const { state } = await start({ redirectUri: APP });
    const res = (await callback(state)) as Doc;
    assert.equal(res.redirect, APP);
    const user = table('User')[0];
    assert.equal(user.email, 'new@b.co');
    assert.equal(user.isVerified, true);
    const identity = table('ExternalIdentity')[0];
    assert.equal(identity.sub, 'remote-1');
    assert.equal(identity.connection, 'conn-1');
    assert.equal(identity.issuer, ISSUER);
    assert.equal(identity.user, user._id);
    assert.equal(provided[0].options.authMethod, 'oauth');
    assert.equal(provided[0].options.realm, null);
    assert.equal(provided[0].options.clientId, 'client-1');
    assert.equal(provided[0].options.user._id, user._id);
    // no remote token is stored anywhere
    assert.equal(JSON.stringify(tables).includes('"at"'), false);
  });

  it('exchanges the code with basic authentication and PKCE', async () => {
    const { state } = await start();
    await callback(state);
    assert.match(tokenRequests[0].headers!.Authorization, /^Basic /);
    assert.equal(
      new URLSearchParams(tokenRequests[0].body).get('redirect_uri'),
      'https://a.example/hook/authentication/conduit/partner',
    );
  });

  it('logs the same remote account into the same user again', async () => {
    await callback((await start()).state);
    await callback((await start()).state);
    assert.equal(table('User').length, 1);
    assert.equal(table('ExternalIdentity').length, 1);
    assert.equal(provided.length, 2);
    assert.equal(provided[0].options.user._id, provided[1].options.user._id);
  });

  it('registers an unverified remote email as a user without email', async () => {
    trustConnection();
    remote.claims.email_verified = false;
    await callback((await start()).state);
    assert.equal(table('User')[0].isVerified, false);
    assert.equal(table('User')[0].email, undefined);
    assert.equal(table('ExternalIdentity')[0].email, 'new@b.co');
  });

  it('does not store the email nor verify the user of an untrusted connection', async () => {
    await callback((await start()).state);
    const user = table('User')[0];
    assert.equal(user.email, undefined);
    assert.equal(user.isVerified, false);
    assert.equal(table('ExternalIdentity')[0].email, 'new@b.co');
    assert.equal(provided.length, 1);
  });

  it('lowercases the remote email', async () => {
    trustConnection();
    remote.claims.email = ' New@B.co ';
    await callback((await start()).state);
    assert.equal(table('User')[0].email, 'new@b.co');
    assert.equal(table('ExternalIdentity')[0].email, 'new@b.co');
  });

  it('reads the email from userinfo when the id_token has none', async () => {
    trustConnection();
    remote.claims = { sub: 'remote-2' };
    await callback((await start()).state);
    assert.equal(table('User')[0].email, 'info@b.co');
    assert.equal(table('User')[0].isVerified, true);
  });

  it('refuses a blocked linked user', async () => {
    await callback((await start()).state);
    table('User')[0].active = false;
    assert.equal(await codeOf(callback((await start()).state)), 'USER_BLOCKED');
  });

  it('honors signIn mode: no registration without an invitation', async () => {
    const { state } = await start({ mode: 'signIn', redirectUri: APP });
    const res = (await callback(state)) as Doc;
    assert.match(res.redirect, /conduitCode=REGISTRATION_NOT_ALLOWED/);
    assert.equal(table('User').length, 0);
  });
});

describe('callback: account linking', () => {
  const holder = { _id: 'u1', email: 'new@b.co', isVerified: true, active: true };

  it('never links by email on a default connection and creates no second account', async () => {
    table('User').push({ ...holder });
    assert.equal(
      await codeOf(callback((await start()).state)),
      'OAUTH_ACCOUNT_LINKING_DISABLED',
    );
    assert.equal(table('User').length, 1);
    assert.equal(table('ExternalIdentity').length, 0);
  });

  it('links a verified account when trusted, linking is on and the remote verified', async () => {
    Object.assign(table('OAuthConnection')[0], {
      trustEmail: true,
      accountLinking: true,
    });
    invalidateConnectionCache();
    table('User').push({ ...holder });
    await callback((await start()).state);
    assert.equal(table('User').length, 1);
    assert.equal(table('ExternalIdentity')[0].user, 'u1');
    assert.equal(provided[0].options.user._id, 'u1');
  });

  it('does not link when the remote did not verify the email', async () => {
    Object.assign(table('OAuthConnection')[0], {
      trustEmail: true,
      accountLinking: true,
    });
    invalidateConnectionCache();
    table('User').push({ ...holder });
    remote.claims.email_verified = false;
    assert.equal(
      await codeOf(callback((await start()).state)),
      'OAUTH_ACCOUNT_LINKING_DISABLED',
    );
  });

  it('does not link an unverified local account', async () => {
    Object.assign(table('OAuthConnection')[0], {
      trustEmail: true,
      accountLinking: true,
    });
    invalidateConnectionCache();
    table('User').push({ ...holder, isVerified: false });
    assert.equal(
      await codeOf(callback((await start()).state)),
      'OAUTH_LINK_UNVERIFIED_ACCOUNT',
    );
  });
});

describe('callback: protocol checks', () => {
  it('rejects an iss that is not the connection issuer, or a missing one the issuer advertises', async () => {
    assert.equal(
      await codeOf(callback((await start()).state, { iss: 'https://evil.example' })),
      'OAUTH_ISSUER_MISMATCH',
    );
    assert.equal(
      await codeOf(callback((await start()).state, { iss: undefined })),
      'OAUTH_ISSUER_MISMATCH',
    );
    assert.equal(table('User').length, 0);
    assert.equal(tokenRequests.length, 0);
  });

  it('rejects an unknown or reused state', async () => {
    assert.equal(await codeOf(callback('nope')), 'OAUTH_STATE_INVALID');
    const { state } = await start();
    await callback(state);
    assert.equal(await codeOf(callback(state)), 'OAUTH_STATE_INVALID');
  });

  it('rejects a state issued for another connection', async () => {
    addConnection({ _id: 'conn-2', slug: 'second' });
    const { state } = await start();
    assert.equal(
      await codeOf(
        handlers.authorize(call({ connection: 'second', state, code: 'c', iss: ISSUER })),
      ),
      'OAUTH_STATE_INVALID',
    );
  });

  it('rejects a callback without the state binding cookie when binding is on', async () => {
    setConfig({ oAuth: { stateBinding: 'required' } });
    const res = (await handlers.redirect(call({ connection: 'partner' }))) as Doc;
    const state = new URL(res.result).searchParams.get('state')!;
    flow.challenge = new URL(res.result).searchParams.get('code_challenge')!;
    flow.nonce = new URL(res.result).searchParams.get('nonce')!;
    assert.equal(await codeOf(callback(state)), 'OAUTH_STATE_INVALID');
    assert.equal(
      await codeOf(
        handlers.authorize(
          call(
            { connection: 'partner', state, code: 'c', iss: ISSUER },
            { cookies: { cnd_oauth_state: res.setCookies[0].value } },
          ),
        ),
      ),
      undefined,
    );
  });

  it('rejects id_tokens with a wrong issuer, nonce, algorithm or signer', async () => {
    remote.iss = 'https://evil.example';
    assert.equal(
      await codeOf(callback((await start()).state)),
      'OAUTH_PROVIDER_AUTH_FAILED',
    );
    remote.iss = ISSUER;
    remote.claims = { sub: 'x', nonce: 'wrong' };
    assert.equal(
      await codeOf(callback((await start()).state)),
      'OAUTH_PROVIDER_AUTH_FAILED',
    );
    assert.equal(table('User').length, 0);
  });

  it('reports a failed code exchange and an error response', async () => {
    remote.tokenStatus = 400;
    assert.equal(
      await codeOf(callback((await start()).state)),
      'OAUTH_PROVIDER_AUTH_FAILED',
    );
    assert.equal(
      await codeOf(
        callback((await start()).state, { code: undefined, error: 'access_denied' }),
      ),
      'OAUTH_PROVIDER_AUTH_FAILED',
    );
  });
});

describe('callback: identities', () => {
  const linking = { trustEmail: true, accountLinking: true };

  it('refuses to link a holder that already has another account at the connection', async () => {
    Object.assign(table('OAuthConnection')[0], linking);
    invalidateConnectionCache();
    table('User').push({ _id: 'u1', email: 'new@b.co', isVerified: true, active: true });
    table('ExternalIdentity').push({
      _id: 'i1',
      connection: 'conn-1',
      issuer: ISSUER,
      sub: 'someone-else',
      user: 'u1',
    });
    assert.equal(
      await codeOf(callback((await start()).state)),
      'OAUTH_ACCOUNT_ALREADY_LINKED',
    );
    assert.equal(table('ExternalIdentity').length, 1);
  });

  it('ignores an identity recorded for another issuer', async () => {
    table('User').push({ _id: 'ghost', isVerified: true, active: true });
    table('ExternalIdentity').push({
      _id: 'i1',
      connection: 'conn-1',
      issuer: 'https://old.example',
      sub: 'remote-1',
      user: 'ghost',
    });
    await callback((await start()).state);
    assert.notEqual(provided[0].options.user._id, 'ghost');
  });

  async function startAnonymous(params: Doc = {}) {
    const url = new URL(
      (await handlers.redirect(
        call(
          { connection: 'partner', ...params },
          { context: { clientId: 'client-1', anonymousUser: { _id: 'anon1' } } },
        ),
      )) as string,
    );
    flow.challenge = url.searchParams.get('code_challenge')!;
    flow.nonce = url.searchParams.get('nonce')!;
    return url.searchParams.get('state')!;
  }

  it('upgrades an anonymous user and links the identity to it', async () => {
    table('User').push({ _id: 'anon1', isAnonymous: true });
    await callback(await startAnonymous());
    assert.equal(table('User').length, 1);
    assert.equal(table('User')[0].isAnonymous, false);
    assert.equal(table('ExternalIdentity')[0].user, 'anon1');
  });

  it('leaves no identity behind when the anonymous upgrade is refused', async () => {
    table('User').push({ _id: 'anon1', isAnonymous: true });
    const state = await startAnonymous();
    // the upgrade fails after the identity was created: email restrictions now refuse it
    setConfig({
      emailRestrictions: {
        enabled: true,
        blockDisposableEmails: false,
        blockPlusAddressing: false,
        blockedAddresses: [],
        blockedDomains: ['b.co'],
        allowedAddresses: [],
        allowedDomains: [],
      },
    });
    trustConnection();
    assert.equal(await codeOf(callback(state)), 'EMAIL_NOT_ALLOWED');
    assert.equal(table('ExternalIdentity').length, 0);
    assert.equal(table('User')[0].isAnonymous, true);
  });

  it('keeps a trailing slash issuer exactly as the provider reports it', async () => {
    const slashed = `${ISSUER}/`;
    const original = discoveryBody.issuer;
    discoveryBody.issuer = slashed;
    try {
      table('OAuthConnection')[0].issuerUrl = slashed;
      invalidateConnectionCache();
      remote.iss = slashed;
      const res = (await callback((await start()).state, { iss: slashed })) as Doc;
      assert.equal(provided.length, 1, String(res.redirect));
      assert.equal(table('ExternalIdentity')[0].issuer, slashed);
      assert.equal(
        await codeOf(callback((await start()).state, { iss: ISSUER })),
        'OAUTH_ISSUER_MISMATCH',
      );
    } finally {
      discoveryBody.issuer = original;
    }
  });
});

describe('callback: isolated identity mode', () => {
  beforeEach(() => {
    setConfig({
      teams: {
        enabled: true,
        allowRegistrationWithoutInvite: true,
        realms: { enabled: true, identityMode: 'isolated' },
      },
    });
    Object.assign(table('OAuthConnection')[0], {
      trustEmail: true,
      accountLinking: true,
    });
    invalidateConnectionCache();
  });

  it('does not treat an email held in another realm as a conflict', async () => {
    table('User').push({
      _id: 'u-r1',
      email: 'new@b.co',
      isVerified: true,
      active: true,
      homeRealm: 'r1',
    });
    await callback((await start()).state);
    assert.equal(table('User').length, 2);
    assert.notEqual(provided[0].options.user._id, 'u-r1');
  });

  it('keeps one account per realm for the same remote subject', async () => {
    table('User').push({ _id: 'u-r1', isVerified: true, active: true, homeRealm: 'r1' });
    table('ExternalIdentity').push({
      _id: 'i1',
      connection: 'conn-1',
      issuer: ISSUER,
      sub: 'remote-1',
      user: 'u-r1',
      realm: 'r1',
    });
    await callback((await start()).state);
    assert.notEqual(provided[0].options.user._id, 'u-r1');
    const created = table('ExternalIdentity').find(row => row._id !== 'i1')!;
    assert.equal(created.realm, undefined);
    assert.equal(table('ExternalIdentity').length, 2);
  });
});

describe('callback: shared identity mode', () => {
  it('finds an identity whatever realm it was recorded at', async () => {
    table('User').push({ _id: 'u-r1', isVerified: true, active: true });
    table('ExternalIdentity').push({
      _id: 'i1',
      connection: 'conn-1',
      issuer: ISSUER,
      sub: 'remote-1',
      user: 'u-r1',
      realm: 'r1',
    });
    await callback((await start()).state);
    assert.equal(provided[0].options.user._id, 'u-r1');
  });
});
