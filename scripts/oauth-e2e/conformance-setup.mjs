// Prepares stack A for the OpenID conformance suite and serves the login stub until stopped.
// Usage: node conformance-setup.mjs [--realm[=slug]] [suiteBase] [publicBase] [outFile]
//   --realm: target a realm issuer (<publicBase>/hook/authentication/oidc/<slug>, default slug "conformance")
//            instead of the global one; creates the team, promotes it to a realm and enables its OAuth server
//   suiteBase: where the suite is served over https (default https://localhost:8443)
//   publicBase: https URL that reaches stack A's client port (default https://localhost:3443); the suite rejects http endpoints
import { writeFileSync } from 'node:fs';
import {
  adminLogin,
  eventually,
  http,
  stacks,
  startLoginStub,
  testPassword,
} from './lib.mjs';

const flags = process.argv.slice(2).filter(a => a.startsWith('--'));
const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
const realmFlag = flags.find(f => f === '--realm' || f.startsWith('--realm='));
const realmSlug = realmFlag ? realmFlag.split('=')[1] || 'conformance' : null;
const suite = args[0] ?? 'https://localhost:8443';
const publicBase = args[1] ?? 'https://localhost:3443';
const out = args[2] ?? '/tmp/oauth-e2e/conformance-config.json';
const alias = 'conduit';
const A = stacks.a.client;
const globalIssuer = `${publicBase}/hook/authentication/oidc`;
const issuer = realmSlug ? `${globalIssuer}/${realmSlug}` : globalIssuer;
const user = {
  email: 'conformance@example.com',
  password: testPassword(),
  ...(realmSlug ? { realm: realmSlug } : {}),
};
const redirectUris = [`${suite}/test/a/${alias}/callback`];

const admin = await adminLogin(stacks.a);
const stub = await startLoginStub(5001, A);
stub.creds = user;
stub.freshLoginForReauth = true;

const ok = (res, what) => {
  if (res.status < 200 || res.status >= 300)
    throw new Error(`${what}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
await eventually(
  async () => (await admin('GET', '/authentication/users')).status === 200,
  'authentication module',
  120000,
);
ok(
  await admin('PATCH', '/config/router', { config: { hostUrl: publicBase } }),
  'router config',
);
ok(
  await admin('PATCH', '/config/authentication', {
    config: {
      ...(realmSlug ? { teams: { enabled: true, realms: { enabled: true } } } : {}),
      oauthServer: { enabled: true, loginUrl: stub.url },
    },
  }),
  'config',
);
let clientsBase = '/authentication/oauth-clients';
if (realmSlug) {
  // the team/realm routes appear a few seconds after the config change
  const team = await eventually(async () => {
    const res = await admin('POST', '/authentication/teams', { name: realmSlug });
    if (res.status === 200) return res.body;
    const list = await admin('GET', `/authentication/teams?search=${realmSlug}`);
    return list.body?.teams?.find?.(t => t.name === realmSlug);
  }, 'team');
  const teamId = team._id;
  const existing = await admin('GET', `/authentication/teams/${teamId}/realm`);
  if (existing.status !== 200) {
    ok(
      await admin('POST', `/authentication/teams/${teamId}/realm`, {
        slug: realmSlug,
        registration: { allowWithoutInvite: true },
        oauthServer: { enabled: true, loginUrl: stub.url },
      }),
      'create realm',
    );
  } else {
    ok(
      await admin('PATCH', `/authentication/teams/${teamId}/realm`, {
        oauthServer: { enabled: true, loginUrl: stub.url },
      }),
      'enable realm oauth server',
    );
  }
  clientsBase = `/authentication/realms/${teamId}/oauth-clients`;
}
await eventually(
  async () =>
    (await http(`${issuer.replace(publicBase, A)}/.well-known/openid-configuration`))
      .status === 200,
  'discovery',
);
await eventually(async () => {
  const res = await http(`${A}/authentication/local/new`, { method: 'POST', json: user });
  return res.status === 200 || res.status === 409 || res.body?.conduitCode;
}, 'user');

const clients = [];
for (const [name, method] of [
  ['conformance client 1', 'client_secret_basic'],
  ['conformance client 2', 'client_secret_basic'],
  ['conformance client post', 'client_secret_post'],
]) {
  const body = ok(
    await admin('POST', clientsBase, {
      name,
      type: 'confidential',
      redirectUris,
      allowedScopes: ['openid', 'profile', 'email', 'offline_access'],
      tokenEndpointAuthMethod: method,
      firstParty: false,
      // the Basic plan sends no PKCE; confidential clients may opt out
      requirePkce: false,
    }),
    'create client',
  );
  clients.push({ client_id: body.client.clientId, client_secret: body.clientSecret });
}

const callback = {
  task: 'Verify Complete',
  match: '*/test/*/callback*',
  commands: [['wait', 'id', 'submission_complete', 10]],
};
const config = {
  alias,
  description: realmSlug
    ? `Conduit OIDC provider (realm ${realmSlug})`
    : 'Conduit OIDC provider',
  server: { discoveryUrl: `${issuer}/.well-known/openid-configuration` },
  client: { client_name: 'conformance client 1', ...clients[0] },
  client2: { client_name: 'conformance client 2', ...clients[1] },
  client_secret_post: clients[2],
  browser: [{ match: `${issuer}/authorize*`, tasks: [callback] }],
  // requests with a bad redirect_uri must not redirect: the browser stays on the provider's JSON error
  override: Object.fromEntries(
    [
      'oidcc-ensure-registered-redirect-uri',
      'oidcc-ensure-redirect-uri-in-authorization-request',
      'oidcc-redirect-uri-query-added',
      'oidcc-redirect-uri-query-mismatch',
      'oidcc-ensure-request-object-with-redirect-uri',
    ].map(test => [
      test,
      {
        browser: [
          {
            match: `${issuer}/authorize*`,
            tasks: [
              {
                task: 'Expect the error response',
                match: `${issuer}/authorize*`,
                commands: [
                  [
                    'wait',
                    'xpath',
                    '//*',
                    10,
                    'redirect_uri',
                    'update-image-placeholder',
                  ],
                ],
              },
            ],
          },
        ],
      },
    ]),
  ),
};
writeFileSync(out, JSON.stringify(config, null, 2));
console.log(`config written to ${out}; login stub on ${stub.url}`);
setInterval(() => {}, 1 << 30);
