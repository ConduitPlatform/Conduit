// Prepares stack A for the OpenID conformance suite and serves the login stub until stopped.
// Usage: node conformance-setup.mjs [suiteBase] [publicBase] [outFile]
//   suiteBase: where the suite is served over https (default https://localhost:8443)
//   publicBase: https URL that reaches stack A's client port (default https://localhost:3443); the suite rejects http endpoints
import { writeFileSync } from 'node:fs';
import { adminLogin, eventually, http, stacks, startLoginStub } from './lib.mjs';

const suite = process.argv[2] ?? 'https://localhost:8443';
const publicBase = process.argv[3] ?? 'https://localhost:3443';
const out = process.argv[4] ?? '/tmp/oauth-e2e/conformance-config.json';
const alias = 'conduit';
const A = stacks.a.client;
const issuer = `${publicBase}/hook/authentication/oidc`;
const user = { email: 'conformance@example.com', password: 'Passw0rd!x1' };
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
    config: { oauthServer: { enabled: true, loginUrl: stub.url } },
  }),
  'config',
);
await eventually(
  async () =>
    (await http(`${A}/hook/authentication/oidc/.well-known/openid-configuration`))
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
    await admin('POST', '/authentication/oauth-clients', {
      name,
      type: 'confidential',
      redirectUris,
      allowedScopes: ['openid', 'profile', 'email', 'offline_access'],
      tokenEndpointAuthMethod: method,
      firstParty: false,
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
  description: 'Conduit OIDC provider',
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
