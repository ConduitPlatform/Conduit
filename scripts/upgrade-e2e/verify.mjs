// Asks 0.17 the questions that 0.16 answered (before.json), and what only 0.17 can show.
// Usage: verify.mjs <plain|leftovers>
import { isDeepStrictEqual } from 'node:util';
import { adminApi, adminLogin, clientApi, load, logIn, ok, save, until } from './lib.mjs';
import { ask, askPermissions } from './questions.mjs';

const { MASTER_KEY, ADMIN_PASSWORD } = process.env;
const [data] = process.argv.slice(2);
const state = load('state.json');
const before = load('before.json');
// What 0.17 answers differently on purpose; undefined is a setting that is gone
const changed = {
  'blocked logs in with a wrong password': 401, // was 403, which told that the user exists
  'setting authentication.accessTokens.jwtSecret': '[REDACTED]',
  'setting email.transportSettings.sendgrid.apiKey': '[REDACTED]',
  'setting email.doc': undefined,
  'setting sms.doc': undefined,
  'setting sms.clickSend.username': undefined,
  'setting sms.clickSend.clicksendApiKey': undefined,
  // 0.16 on PostgreSQL has these two values, but leaves them out of its answers
  'owner is': ['owner@example.com', 'Boss', false],
  'stored: Doc': before['stored: Doc'].map(d => ({ reviewers: state.authors, ...d })),
};
let failures = 0;
function check(name, passed, details) {
  if (!passed) failures++;
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name}`);
  if (!passed) console.log(`     ${JSON.stringify(details, null, 2).slice(0, 2000)}`);
}

// `admin` still had the password `admin`: 0.17 replaces it, and asks for a new one
const refused = await until('admin API', async () => {
  const res = await adminLogin(MASTER_KEY, 'admin', 'admin');
  return res.status < 500 && res;
});
check('the password "admin" does not work anymore', refused.status === 401, refused);
let admin = await adminApi(MASTER_KEY, 'admin', ADMIN_PASSWORD);
const locked = await admin('GET', '/admins');
check('the generated password has to be changed', locked.status === 403, locked);
const newPassword = 'New-pass-of-admin-1';
await ok(admin('PUT', '/change-password', { oldPassword: ADMIN_PASSWORD, newPassword }));
admin = await adminApi(MASTER_KEY, 'admin', newPassword);

const names = ['database', 'router', 'authentication', 'authorization', 'storage'];
if (state.withChat) names.push('chat');
await until('all modules to serve', async () => {
  const { modules } = await ok(admin('GET', '/config/modules'));
  return [...names, 'communications'].every(name =>
    modules.some(m => m.moduleName === name && m.serving),
  );
});
const api = clientApi(state.app);
await until('client routes', async () => {
  const { paths } = await ok(api('GET', '/swagger.json'));
  return [
    '/authentication/teams/{teamId}/members',
    '/storage/file/data/{id}',
    '/database/Doc/{id}',
    '/database/function/authorsByName',
    ...(state.withChat ? ['/chat/messages'] : []),
  ].every(path => paths[path]);
});

const wanted = { ...before, ...changed };
if (data === 'leftovers') {
  // The step of the cleanup guide for every upgrade. It works in the background.
  await ok(admin('POST', '/authorization/indexer/reconstruct', { soft: true }));
  await until('the rebuild', async () => {
    const permissions = Object.entries(await askPermissions(admin, state));
    return permissions.every(([question, answer]) => answer === wanted[question]);
  }).catch(() => {}); // the comparison below shows what is different
}
// As stored: without what JSON does not have
const after = JSON.parse(JSON.stringify(await ask(admin, state)));
save(`after-${data}.json`, after);
for (const question of Object.keys(wanted)) {
  if (isDeepStrictEqual(after[question], wanted[question])) continue;
  check(question, false, { before: before[question], after: after[question] });
}
console.log(`${Object.keys(wanted).length} questions compared`);

const { owner } = state.users;
const renewed = await api('POST', '/authentication/renew', { token: owner.refreshToken });
check('a refresh token of 0.16 can be used', renewed.status === 200, renewed);

// Old files can also be changed and deleted, and there is room for new ones
const { accessToken: token } = await ok(logIn(api, owner));
const text = { data: Buffer.from('new').toString('base64'), mimeType: 'text/plain' };
const old = `/storage/file/${state.files.private}`;
for (const [what, ...request] of [
  ['replaced', 'PATCH', old, { token, body: text }],
  ['deleted', 'DELETE', old, { token }],
  ['uploaded', 'POST', '/storage/file', { token, body: { ...text, name: 'new.txt' } }],
]) {
  const res = await api(...request);
  check(`a file can be ${what}`, res.status === 200, res);
}

// Descriptions of an API must not point to types that they do not have
for (const [name, call] of Object.entries({ admin, client: api })) {
  const text = JSON.stringify(await ok(call('GET', '/swagger.json')));
  const { schemas } = JSON.parse(text).components;
  const used = new Set(text.match(/(?<=#\/components\/schemas\/)\w+/g));
  const missing = [...used].filter(type => !schemas[type]);
  check(`the ${name} API describes its types`, missing.length === 0, missing);
}

console.log(failures ? `${failures} checks failed` : 'The upgrade is fine');
process.exit(failures ? 1 : 0);
