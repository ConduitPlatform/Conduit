// Two real Conduit stacks (see start.sh): A is the OpenID provider, B logs users in through A.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as oidc from 'openid-client';
import {
  Browser,
  adminLogin,
  eventually,
  http,
  sleep,
  stacks,
  startLoginStub,
  testPassword,
} from './lib.mjs';

const RP_CALLBACK = 'http://localhost:5100/cb';
const PASSWORD = testPassword();
const run = randomBytes(3).toString('hex');
const allow = { execute: [oidc.allowInsecureRequests] };

let failures = 0;
async function step(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures++;
    console.log(
      `FAIL ${name}\n     ${String(e.stack ?? e)
        .split('\n')
        .slice(0, 6)
        .join('\n     ')}`,
    );
  }
}

const A = stacks.a.client;
const B = stacks.b.client;
const adminA = await adminLogin(stacks.a);
const adminB = await adminLogin(stacks.b);
for (const [name, admin] of [
  ['A', adminA],
  ['B', adminB],
]) {
  await eventually(
    async () => (await admin('GET', '/authentication/users')).status === 200,
    `stack ${name} authentication module`,
    120000,
  );
}
const stub = await startLoginStub(5001, A);

/** Models and routes appear a few seconds after a config change: retry until the call succeeds. */
const settled = (call, what) =>
  eventually(
    async () => {
      const res = await call();
      return res.status >= 200 && res.status < 300 ? res.body : null;
    },
    what,
    60000,
  );

const expectOk = (res, what) => {
  assert.ok(
    res.status >= 200 && res.status < 300,
    `${what}: ${res.status} ${JSON.stringify(res.body)}`,
  );
  return res.body;
};

/** Runs the browser part of an authorization request up to the relying party callback. */
async function browserAuthorize(authUrl, creds) {
  stub.creds = creds;
  stub.outcome = null;
  const browser = new Browser();
  const result = await browser.follow(authUrl.toString(), RP_CALLBACK);
  return { ...result, outcome: stub.outcome };
}

/** Full code flow with openid-client against `issuer`; returns what the RP ends up holding. */
async function codeFlow({
  issuer,
  clientId,
  clientSecret,
  creds,
  scope = 'openid profile email offline_access',
}) {
  const config = await oidc.discovery(
    new URL(issuer),
    clientId,
    undefined,
    oidc.ClientSecretBasic(clientSecret),
    allow,
  );
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const authUrl = oidc.buildAuthorizationUrl(config, {
    redirect_uri: RP_CALLBACK,
    scope,
    state,
    nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
  });
  const hop = await browserAuthorize(authUrl, creds);
  if (!hop.stoppedAt) return { config, hop };
  const tokens = await oidc.authorizationCodeGrant(config, new URL(hop.stoppedAt), {
    pkceCodeVerifier: verifier,
    expectedState: state,
    expectedNonce: nonce,
    idTokenExpected: true,
  });
  return { config, hop, tokens, claims: tokens.claims() };
}

const globalUser = { email: `global-${run}@example.com`, password: PASSWORD };
const realmUser = {
  email: `member-${run}@example.com`,
  password: PASSWORD,
  realm: `acme${run}`,
};
const realmSlug = realmUser.realm;
let teamId;
const issuerA = `${A}/hook/authentication/oidc`;
const issuerRealm = `${issuerA}/${realmSlug}`;

await step('A: enable teams, realms and the global OAuth server', async () => {
  expectOk(
    await adminA('PATCH', '/config/authentication', {
      config: {
        teams: { enabled: true, realms: { enabled: true } },
        oauthServer: { enabled: true, loginUrl: stub.url },
      },
    }),
    'config',
  );
  await settled(
    () => http(`${A}/authentication/local/new`, { method: 'POST', json: globalUser }),
    'global user',
  );
  const team = await settled(
    () => adminA('POST', '/authentication/teams', { name: realmSlug }),
    'team',
  );
  teamId = team._id;
  const realm = await settled(
    () =>
      adminA('POST', `/authentication/teams/${teamId}/realm`, {
        slug: realmSlug,
        registration: { allowWithoutInvite: true },
        oauthServer: { enabled: true, loginUrl: stub.url },
      }),
    'promote',
  );
  assert.equal(realm.settings.oauthServer.issuer, issuerRealm);
  await settled(
    () => http(`${A}/authentication/local/new`, { method: 'POST', json: realmUser }),
    'realm user',
  );
  await eventually(
    async () =>
      (await http(`${issuerA}/.well-known/openid-configuration`)).status === 200,
    'global discovery',
  );
  await eventually(
    async () =>
      (await http(`${issuerRealm}/.well-known/openid-configuration`)).status === 200,
    'realm discovery',
  );
});

async function createClient(base, extra = {}) {
  const body = expectOk(
    await adminA('POST', base, {
      name: 'e2e app',
      type: 'confidential',
      redirectUris: [RP_CALLBACK],
      allowedScopes: ['openid', 'profile', 'email', 'offline_access'],
      tokenEndpointAuthMethod: 'client_secret_basic',
      firstParty: false,
      ...extra,
    }),
    'create client',
  );
  assert.ok(body.clientSecret, 'secret shown once');
  assert.ok(
    !('clientSecret' in body.client) && !('secretHash' in body.client),
    'client row has no secret',
  );
  return {
    clientId: body.client.clientId,
    clientSecret: body.clientSecret,
    id: body.client._id,
  };
}

/** Checks a working issuer. */
async function issuerSuite(label, issuer, base, creds, foreignCreds) {
  const client = await createClient(base);
  let flow;
  await step(
    `${label}: discovery, authorize with PKCE+nonce, login stub, resume, code exchange, id_token`,
    async () => {
      stub.readDetails = true;
      flow = await codeFlow({ issuer, ...client, creds }).finally(
        () => (stub.readDetails = false),
      );
      assert.ok(
        flow.hop.outcome?.ok,
        `login stub failed: ${JSON.stringify(flow.hop.outcome)}`,
      );
      const shown = flow.hop.outcome.details;
      assert.equal(shown.client.name, 'e2e app');
      assert.equal(shown.client.clientId, client.clientId);
      assert.equal(shown.issuer, issuer);
      assert.deepEqual([...shown.scopes].sort(), [
        'email',
        'offline_access',
        'openid',
        'profile',
      ]);
      assert.equal(shown.consentRequired, true);
      assert.ok(flow.tokens, 'no tokens');
      assert.equal(flow.claims.iss, issuer);
      assert.equal(flow.claims.aud, client.clientId);
      assert.ok(flow.claims.sub);
      assert.equal(flow.claims.email, creds.email);
      assert.ok(flow.tokens.refresh_token, 'offline_access gives a refresh token');
      assert.equal(flow.tokens.token_type.toLowerCase(), 'bearer');
    },
  );
  if (!flow?.tokens) return client;

  await step(`${label}: userinfo`, async () => {
    const info = await oidc.fetchUserInfo(
      flow.config,
      flow.tokens.access_token,
      flow.claims.sub,
    );
    assert.equal(info.sub, flow.claims.sub);
    assert.equal(info.email, creds.email);
  });

  await step(
    `${label}: Conduit API rejects the OAuth access token, userinfo rejects a Conduit token`,
    async () => {
      const asBearer = { authorization: `Bearer ${flow.tokens.access_token}` };
      const api = await http(`${A}/authentication/user`, { headers: asBearer });
      assert.equal(api.status, 401, JSON.stringify(api.body));
      const conduit = flow.hop.outcome.accessToken;
      const ui = await http(`${issuer}/userinfo`, {
        headers: { authorization: `Bearer ${conduit}` },
      });
      assert.equal(ui.status, 401);
      assert.match(ui.headers.get('www-authenticate') ?? '', /^Bearer/);
    },
  );

  let rotated;
  await step(`${label}: refresh rotates the token`, async () => {
    rotated = await oidc.refreshTokenGrant(flow.config, flow.tokens.refresh_token);
    assert.ok(rotated.access_token && rotated.refresh_token);
    assert.notEqual(rotated.refresh_token, flow.tokens.refresh_token);
  });
  await step(
    `${label}: reusing the old refresh token after the grace window fails and kills the family`,
    async () => {
      await sleep(11_000);
      await assert.rejects(
        oidc.refreshTokenGrant(flow.config, flow.tokens.refresh_token),
        e =>
          e instanceof oidc.ResponseBodyError &&
          e.error === 'invalid_grant' &&
          e.status === 400,
      );
      await assert.rejects(
        oidc.refreshTokenGrant(flow.config, rotated.refresh_token),
        e => e instanceof oidc.ResponseBodyError && e.error === 'invalid_grant',
      );
    },
  );

  await step(`${label}: revoke`, async () => {
    const second = await codeFlow({ issuer, ...client, creds });
    assert.ok(second.tokens?.refresh_token, 'second login');
    await oidc.tokenRevocation(second.config, second.tokens.refresh_token);
    await assert.rejects(
      oidc.refreshTokenGrant(second.config, second.tokens.refresh_token),
      e => e instanceof oidc.ResponseBodyError && e.error === 'invalid_grant',
    );
  });

  await step(`${label}: a user of the other scope is refused`, async () => {
    const res = await codeFlow({ issuer, ...client, creds: foreignCreds });
    assert.equal(res.tokens, undefined, 'no tokens for a foreign user');
    const o = res.hop.outcome;
    assert.equal(o?.ok, false, JSON.stringify(o));
    console.log(`     refused at ${o.stage} (${o.status} ${o.code})`);
  });
  return client;
}

const globalClient = await issuerSuite(
  'global issuer',
  issuerA,
  '/authentication/oauth-clients',
  globalUser,
  realmUser,
);
const realmClient = await issuerSuite(
  'realm issuer',
  issuerRealm,
  `/authentication/realms/${teamId}/oauth-clients`,
  realmUser,
  globalUser,
);

await step('negative: bad redirect_uri is never redirected', async () => {
  const u = new URL(`${issuerA}/authorize`);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: globalClient.clientId,
    redirect_uri: 'http://localhost:5100/evil',
    scope: 'openid',
    state: 'x',
    code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256',
  }).toString();
  const res = await fetch(u, { redirect: 'manual' });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
});

await step('negative: missing PKCE redirects with an error', async () => {
  const u = new URL(`${issuerA}/authorize`);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: globalClient.clientId,
    redirect_uri: RP_CALLBACK,
    scope: 'openid',
    state: 'xyz',
  }).toString();
  const res = await fetch(u, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('location'));
  assert.equal(`${loc.origin}${loc.pathname}`, RP_CALLBACK);
  assert.equal(loc.searchParams.get('error'), 'invalid_request');
  assert.equal(loc.searchParams.get('state'), 'xyz');
  assert.equal(loc.searchParams.get('iss'), issuerA);
});

await step('negative: /token returns RFC 6749 errors', async () => {
  const basic =
    'Basic ' +
    Buffer.from(`${globalClient.clientId}:${globalClient.clientSecret}`).toString(
      'base64',
    );
  const form = {
    grant_type: 'authorization_code',
    code: 'nope',
    redirect_uri: RP_CALLBACK,
    code_verifier: 'v'.repeat(43),
  };
  let res = await http(`${issuerA}/token`, {
    method: 'POST',
    form,
    headers: { authorization: basic },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_grant');
  assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  res = await http(`${issuerA}/token`, {
    method: 'POST',
    form: { ...form, grant_type: 'password' },
    headers: { authorization: basic },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'unsupported_grant_type');
  res = await http(`${issuerA}/token`, {
    method: 'POST',
    form,
    headers: {
      authorization:
        'Basic ' + Buffer.from(`${globalClient.clientId}:wrong`).toString('base64'),
    },
  });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'invalid_client');
  res = await http(`${issuerA}/token`, { method: 'POST', form: {} });
  assert.ok(res.status === 400 || res.status === 401);
  assert.ok(res.body.error, JSON.stringify(res.body));
});

await step('negative: CORS preflight on /token and discovery headers', async () => {
  const res = await fetch(`${issuerA}/token`, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://spa.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type,authorization',
    },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const disc = await fetch(`${issuerA}/.well-known/openid-configuration`, {
    headers: { origin: 'https://spa.example' },
  });
  assert.equal(disc.headers.get('access-control-allow-origin'), '*');
});

async function connectionFlow(slug, realm, creds) {
  stub.creds = creds;
  stub.outcome = null;
  const browser = new Browser();
  const q = realm ? `?realm=${realm}` : '';
  // like the built-in providers, init answers with the authorize URL for the app to open
  const init = (await browser.follow(`${B}/authentication/init/conduit/${slug}${q}`))
    .final;
  if (init.status !== 200) return { final: init, outcome: null };
  const result = await browser.follow(init.body.result);
  return { ...result, outcome: stub.outcome };
}

const slug = `a-realm-${run}`;
let connection;
await step('B: create a connection to the A realm issuer and discover it', async () => {
  const disc = expectOk(
    await adminB('POST', '/authentication/oauth-connections/discover', {
      issuerUrl: issuerRealm,
    }),
    'discover',
  );
  assert.equal(disc.issuer, issuerRealm);
  assert.equal(disc.realm, realmSlug);
  const globalDisc = expectOk(
    await adminB('POST', '/authentication/oauth-connections/discover', {
      issuerUrl: issuerA,
    }),
    'discover global',
  );
  assert.equal(globalDisc.realm ?? null, null);
  connection = expectOk(
    await adminB('POST', '/authentication/oauth-connections', {
      slug,
      displayName: 'A realm',
      issuerUrl: issuerRealm,
      clientId: 'placeholder',
      clientSecret: 'placeholder',
      scopes: ['openid', 'profile', 'email'],
      enabled: true,
    }),
    'create connection',
  );
  assert.equal(connection.callbackUrl, `${B}/hook/authentication/conduit/${slug}`);
  assert.equal(connection.hasClientSecret, true);
  assert.ok(!('clientSecret' in connection));
  const app = await createClient(`/authentication/realms/${teamId}/oauth-clients`, {
    name: 'B',
    redirectUris: [connection.callbackUrl],
  });
  connection = expectOk(
    await adminB('PATCH', `/authentication/oauth-connections/${connection._id}`, {
      clientId: app.clientId,
      clientSecret: app.clientSecret,
    }),
    'patch connection',
  );
  const list = expectOk(await adminB('GET', '/authentication/oauth-connections'), 'list');
  assert.ok(list.connections.some(c => c.slug === slug && !('clientSecret' in c)));
  await eventually(
    async () => (await http(`${B}/authentication/init/conduit/${slug}`)).status !== 404,
    'B connection route',
  );
});

let bUserId;
await step(
  'B: login through A creates a user, tokens and an ExternalIdentity',
  async () => {
    const res = await connectionFlow(slug, null, realmUser);
    assert.ok(res.outcome?.ok, JSON.stringify(res.outcome));
    assert.equal(res.final?.status, 200, JSON.stringify(res.final));
    assert.ok(
      res.final.body.accessToken && res.final.body.refreshToken,
      JSON.stringify(res.final.body),
    );
    const me = expectOk(
      await http(`${B}/authentication/user`, {
        headers: { authorization: `Bearer ${res.final.body.accessToken}` },
      }),
      'B /user',
    );
    // an untrusted connection keeps the remote email on the identity, never on the user
    assert.ok(!me.email, 'user holds no remote email');
    assert.equal(me.isVerified, false);
    bUserId = me._id;
    const ids = expectOk(
      await adminB('GET', `/authentication/users/${bUserId}/external-identities`),
      'identities',
    );
    assert.equal(ids.identities.length, 1);
    assert.equal(ids.identities[0].connection.slug, slug);
    assert.equal(ids.identities[0].email, realmUser.email);
    assert.ok(ids.identities[0].sub);
  },
);

await step('B: a second login reuses the same user and identity', async () => {
  const res = await connectionFlow(slug, null, realmUser);
  assert.equal(res.final?.status, 200, JSON.stringify(res.final));
  const me = expectOk(
    await http(`${B}/authentication/user`, {
      headers: { authorization: `Bearer ${res.final.body.accessToken}` },
    }),
    'B /user',
  );
  assert.equal(me._id, bUserId);
  const ids = expectOk(
    await adminB('GET', `/authentication/users/${bUserId}/external-identities`),
    'identities',
  );
  assert.equal(ids.identities.length, 1);
});

await step(
  'B: account linking is off by default (verified local user with the same email is refused)',
  async () => {
    const email = `linked-${run}@example.com`;
    const { user } = expectOk(
      await adminB('POST', '/authentication/users', { email, password: PASSWORD }),
      'B user',
    );
    assert.equal(user.isVerified, true);
    // the same email exists as a realm member on A
    expectOk(
      await http(`${A}/authentication/local/new`, {
        method: 'POST',
        json: { email, password: PASSWORD, realm: realmSlug },
      }),
      'A user',
    );
    const res = await connectionFlow(slug, null, {
      email,
      password: PASSWORD,
      realm: realmSlug,
    });
    assert.ok(res.outcome?.ok, JSON.stringify(res.outcome));
    assert.notEqual(res.final?.status, 200, 'must not issue tokens');
    assert.equal(
      res.final?.body?.conduitCode,
      'OAUTH_ACCOUNT_LINKING_DISABLED',
      JSON.stringify(res.final),
    );
    const ids = expectOk(
      await adminB('GET', `/authentication/users/${user._id}/external-identities`),
      'identities',
    );
    assert.equal(ids.identities.length, 0);
  },
);

await step(
  'B: with trustEmail and accountLinking on, a verified remote email links to the local user',
  async () => {
    const email = `link-${run}@example.com`;
    const { user: local } = expectOk(
      await adminB('POST', '/authentication/users', { email, password: PASSWORD }),
      'B user',
    );
    const { user: remote } = expectOk(
      await http(`${A}/authentication/local/new`, {
        method: 'POST',
        json: { email, password: PASSWORD, realm: realmSlug },
      }),
      'A user',
    );
    expectOk(
      await adminA('PATCH', `/authentication/users/${remote._id}`, { isVerified: true }),
      'verify on A',
    );
    const refused = await connectionFlow(slug, null, {
      email,
      password: PASSWORD,
      realm: realmSlug,
    });
    assert.equal(refused.final?.body?.conduitCode, 'OAUTH_ACCOUNT_LINKING_DISABLED');
    expectOk(
      await adminB('PATCH', `/authentication/oauth-connections/${connection._id}`, {
        trustEmail: true,
        accountLinking: true,
      }),
      'enable linking',
    );
    try {
      const res = await eventually(async () => {
        const r = await connectionFlow(slug, null, {
          email,
          password: PASSWORD,
          realm: realmSlug,
        });
        return r.final?.status === 200 ? r : null;
      }, 'linked login');
      const me = expectOk(
        await http(`${B}/authentication/user`, {
          headers: { authorization: `Bearer ${res.final.body.accessToken}` },
        }),
        'B /user',
      );
      assert.equal(me._id, local._id);
      const ids = expectOk(
        await adminB('GET', `/authentication/users/${local._id}/external-identities`),
        'identities',
      );
      assert.equal(ids.identities.length, 1);
    } finally {
      expectOk(
        await adminB('PATCH', `/authentication/oauth-connections/${connection._id}`, {
          trustEmail: false,
          accountLinking: false,
        }),
        'restore',
      );
    }
  },
);

await step('B: realm opt-in is enforced for connections', async () => {
  expectOk(
    await adminB('PATCH', '/config/authentication', {
      config: { teams: { enabled: true, realms: { enabled: true } } },
    }),
    'B config',
  );
  const team = await eventually(async () => {
    const r = await adminB('POST', '/authentication/teams', { name: `bteam${run}` });
    return r.status === 200 ? r.body : null;
  }, 'B teams route');
  const bSlug = `bteam${run}`;
  expectOk(
    await adminB('POST', `/authentication/teams/${team._id}/realm`, {
      slug: bSlug,
      registration: { allowWithoutInvite: true },
    }),
    'B promote',
  );
  const fresh = {
    email: `optin-${run}@example.com`,
    password: PASSWORD,
    realm: realmSlug,
  };
  expectOk(
    await http(`${A}/authentication/local/new`, { method: 'POST', json: fresh }),
    'A user',
  );
  const refused = await eventually(async () => {
    const r = await connectionFlow(slug, bSlug, fresh);
    return r.final && r.final.status !== 200 && r.final.body?.conduitCode ? r : null;
  }, 'realm refusal');
  console.log(`     refused: ${refused.final.status} ${refused.final.body.conduitCode}`);
  assert.equal(refused.final.body.conduitCode, 'STRATEGY_NOT_AVAILABLE_FOR_REALM');
  expectOk(
    await adminB('PATCH', `/authentication/teams/${team._id}/realm`, {
      strategies: { connections: [{ connection: connection._id }] },
    }),
    'allow connection',
  );
  const res = await eventually(
    async () => {
      const r = await connectionFlow(slug, bSlug, fresh);
      return r.final?.status === 200 ? r : null;
    },
    'realm login after opt-in',
    20000,
  );
  const me = expectOk(
    await http(`${B}/authentication/user`, {
      headers: { authorization: `Bearer ${res.final.body.accessToken}` },
    }),
    'B /user',
  );
  assert.ok(me._id && !me.email && me.isVerified === false);
});

await step('B: connection to the global issuer logs in a global user', async () => {
  const gslug = `a-global-${run}`;
  let conn = expectOk(
    await adminB('POST', '/authentication/oauth-connections', {
      slug: gslug,
      displayName: 'A global',
      issuerUrl: issuerA,
      clientId: 'placeholder',
      clientSecret: 'placeholder',
      enabled: true,
    }),
    'create global connection',
  );
  const app = await createClient('/authentication/oauth-clients', {
    name: 'B global',
    redirectUris: [conn.callbackUrl],
  });
  expectOk(
    await adminB('PATCH', `/authentication/oauth-connections/${conn._id}`, {
      clientId: app.clientId,
      clientSecret: app.clientSecret,
    }),
    'patch',
  );
  // B has realms on now; without a realm the login is global
  const res = await eventually(async () => {
    const r = await connectionFlow(gslug, null, globalUser);
    return r.final?.status === 200 || r.outcome ? r : null;
  }, 'global connection login');
  assert.equal(res.final?.status, 200, JSON.stringify(res.final));
  const me = expectOk(
    await http(`${B}/authentication/user`, {
      headers: { authorization: `Bearer ${res.final.body.accessToken}` },
    }),
    'B /user',
  );
  assert.ok(me._id && !me.email && me.isVerified === false);
});

/** Browser leg only: returns the callback URL the browser would land on. */
async function authorizeOnly({
  issuer,
  clientId,
  clientSecret,
  creds,
  extra = {},
  scope = 'openid email offline_access',
  publicClient = false,
}) {
  const config = await oidc.discovery(
    new URL(issuer),
    clientId,
    undefined,
    publicClient ? oidc.None() : oidc.ClientSecretBasic(clientSecret),
    allow,
  );
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const authUrl = oidc.buildAuthorizationUrl(config, {
    redirect_uri: RP_CALLBACK,
    scope,
    state,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    ...extra,
  });
  const hop = await browserAuthorize(authUrl, creds);
  return {
    config,
    hop,
    verifier,
    state,
    callback: hop.stoppedAt ? new URL(hop.stoppedAt) : null,
  };
}

await step(
  'lifecycle: an authorization code is single use and reuse revokes what it issued',
  async () => {
    const f = await authorizeOnly({
      issuer: issuerA,
      ...globalClient,
      creds: globalUser,
    });
    const code = f.callback.searchParams.get('code');
    assert.equal(f.callback.searchParams.get('iss'), issuerA);
    const basic =
      'Basic ' +
      Buffer.from(`${globalClient.clientId}:${globalClient.clientSecret}`).toString(
        'base64',
      );
    const form = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: RP_CALLBACK,
      code_verifier: f.verifier,
    };
    const first = await http(`${issuerA}/token`, {
      method: 'POST',
      form,
      headers: { authorization: basic },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const again = await http(`${issuerA}/token`, {
      method: 'POST',
      form,
      headers: { authorization: basic },
    });
    assert.equal(again.status, 400);
    assert.equal(again.body.error, 'invalid_grant');
    const refresh = await http(`${issuerA}/token`, {
      method: 'POST',
      form: { grant_type: 'refresh_token', refresh_token: first.body.refresh_token },
      headers: { authorization: basic },
    });
    assert.equal(refresh.status, 400, 'tokens issued from a replayed code are revoked');
    const wrongVerifier = await authorizeOnly({
      issuer: issuerA,
      ...globalClient,
      creds: globalUser,
    });
    const bad = await http(`${issuerA}/token`, {
      method: 'POST',
      headers: { authorization: basic },
      form: {
        ...form,
        code: wrongVerifier.callback.searchParams.get('code'),
        code_verifier: 'x'.repeat(50),
      },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'invalid_grant');
  },
);

await step('lifecycle: public client with PKCE, userinfo via POST', async () => {
  const pub = await adminA('POST', '/authentication/oauth-clients', {
    name: 'spa',
    type: 'public',
    redirectUris: [RP_CALLBACK],
    allowedScopes: ['openid', 'email'],
    tokenEndpointAuthMethod: 'none',
    firstParty: false,
  });
  const client = expectOk(pub, 'public client').client;
  assert.equal(pub.body.clientSecret, undefined);
  const f = await authorizeOnly({
    issuer: issuerA,
    clientId: client.clientId,
    creds: globalUser,
    scope: 'openid email',
    publicClient: true,
  });
  const tokens = await oidc.authorizationCodeGrant(f.config, f.callback, {
    pkceCodeVerifier: f.verifier,
    expectedState: f.state,
  });
  assert.equal(tokens.refresh_token, undefined, 'no offline_access, no refresh token');
  const ui = await http(`${issuerA}/userinfo`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  assert.equal(ui.status, 200, JSON.stringify(ui.body));
  assert.equal(ui.body.email, globalUser.email);
});

await step(
  'lifecycle: a denied consent comes back as access_denied with state and iss',
  async () => {
    stub.consent = 'denied';
    try {
      const f = await authorizeOnly({
        issuer: issuerA,
        ...globalClient,
        creds: globalUser,
        extra: { prompt: 'consent' },
      });
      assert.equal(
        f.callback?.searchParams.get('error'),
        'access_denied',
        JSON.stringify(f.hop),
      );
      assert.equal(f.callback.searchParams.get('state'), f.state);
      assert.equal(f.callback.searchParams.get('iss'), issuerA);
    } finally {
      stub.consent = 'granted';
    }
  },
);

await step('lifecycle: blocking the user kills refresh', async () => {
  const email = `blocked-${run}@example.com`;
  await settled(
    () =>
      http(`${A}/authentication/local/new`, {
        method: 'POST',
        json: { email, password: PASSWORD },
      }),
    'user',
  );
  const flow = await codeFlow({
    issuer: issuerA,
    ...globalClient,
    creds: { email, password: PASSWORD },
  });
  assert.ok(flow.tokens?.refresh_token, JSON.stringify(flow.hop));
  expectOk(
    await adminA('POST', `/authentication/users/${flow.claims.sub}/block`, {}),
    'block',
  );
  await assert.rejects(
    oidc.refreshTokenGrant(flow.config, flow.tokens.refresh_token),
    e => e instanceof oidc.ResponseBodyError && e.error === 'invalid_grant',
  );
  const ui = await http(`${issuerA}/userinfo`, {
    headers: { authorization: `Bearer ${flow.tokens.access_token}` },
  });
  assert.equal(ui.status, 401);
});

await step('B: redirectUri param delivers the tokens by redirect', async () => {
  const target = 'http://localhost:5200/done';
  expectOk(
    await adminB('PATCH', '/config/authentication', {
      config: { redirectUris: { whitelistedUris: [target] } },
    }),
    'whitelist',
  );
  const gslug = (
    await adminB('GET', '/authentication/oauth-connections')
  ).body.connections.find(c => c.slug.startsWith('a-global')).slug;
  stub.creds = globalUser;
  const browser = new Browser();
  const init = await eventually(
    async () => {
      const r = (
        await browser.follow(
          `${B}/authentication/init/conduit/${gslug}?redirectUri=${encodeURIComponent(target)}`,
        )
      ).final;
      return r.status === 200 ? r : null;
    },
    'init with redirectUri',
    30000,
  );
  const hop = await browser.follow(init.body.result, target);
  assert.ok(hop.stoppedAt, JSON.stringify(hop));
  const u = new URL(hop.stoppedAt);
  assert.ok(u.searchParams.get('accessToken'), hop.stoppedAt);
});

await step(
  'lifecycle: signing key rotation keeps old ids verifiable and new logins working',
  async () => {
    const before = await codeFlow({
      issuer: issuerA,
      ...globalClient,
      creds: globalUser,
    });
    assert.ok(before.tokens, JSON.stringify(before.hop));
    expectOk(
      await adminA('POST', '/authentication/oauth-server/signing-keys/rotate', {
        force: true,
      }),
      'rotate',
    );
    await sleep(2000);
    const jwks = await http(`${issuerA}/jwks`);
    assert.ok(
      jwks.body.keys.length >= 2,
      `both keys published: ${JSON.stringify(jwks.body.keys.map(k => k.kid))}`,
    );
    const after = await codeFlow({ issuer: issuerA, ...globalClient, creds: globalUser });
    assert.ok(after.tokens, JSON.stringify(after.hop));
    assert.notEqual(
      JSON.parse(Buffer.from(after.tokens.id_token.split('.')[0], 'base64url')).kid,
      JSON.parse(Buffer.from(before.tokens.id_token.split('.')[0], 'base64url')).kid,
    );
    const info = await oidc.fetchUserInfo(
      before.config,
      before.tokens.access_token,
      before.claims.sub,
    );
    assert.equal(info.sub, before.claims.sub);
  },
);

await step(
  'B: login after the key rotation refetches the unknown kid of the issuer',
  async () => {
    const gslug = (
      await adminB('GET', '/authentication/oauth-connections')
    ).body.connections.find(c => c.slug.startsWith('a-global')).slug;
    await sleep(31_000); // B refetches a JWKS at most every 30 s
    const res = await connectionFlow(gslug, null, globalUser);
    assert.equal(res.final?.status, 200, JSON.stringify(res.final));
  },
);

await step(
  'realm issuer: disabling the OAuth server takes the issuer and its grants down',
  async () => {
    const flow = await codeFlow({
      issuer: issuerRealm,
      ...realmClient,
      creds: realmUser,
    });
    assert.ok(flow.tokens?.refresh_token, JSON.stringify(flow.hop));
    expectOk(
      await adminA('PATCH', `/authentication/teams/${teamId}/realm`, {
        oauthServer: { enabled: false },
      }),
      'disable',
    );
    await eventually(
      async () =>
        (await http(`${issuerRealm}/.well-known/openid-configuration`)).status >= 400,
      'issuer routes gone',
    );
    await assert.rejects(oidc.refreshTokenGrant(flow.config, flow.tokens.refresh_token));
    const ui = await http(`${issuerRealm}/userinfo`, {
      headers: { authorization: `Bearer ${flow.tokens.access_token}` },
    });
    assert.ok(ui.status >= 400, `userinfo still answers ${ui.status}`);
    const disc = await http(`${issuerRealm}/.well-known/openid-configuration`);
    assert.ok(disc.status >= 400, `discovery still answers ${disc.status}`);
    // grants do not come back with the issuer
    expectOk(
      await adminA('PATCH', `/authentication/teams/${teamId}/realm`, {
        oauthServer: { enabled: true },
      }),
      'enable',
    );
    await eventually(
      async () =>
        (await http(`${issuerRealm}/.well-known/openid-configuration`)).status === 200,
      'issuer back',
    );
    await assert.rejects(
      oidc.refreshTokenGrant(flow.config, flow.tokens.refresh_token),
      e => e instanceof oidc.ResponseBodyError && e.error === 'invalid_grant',
    );
  },
);

stub.server.close();
console.log(failures ? `\n${failures} step(s) failed` : '\nall steps passed');
process.exit(failures ? 1 : 0);
