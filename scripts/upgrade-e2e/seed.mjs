// Fills a new 0.16 deployment with data and writes down how it answers (questions.mjs).
import assert from 'node:assert/strict';
import {
  adminApi,
  clientApi,
  ok,
  save,
  sendMessage,
  sleep,
  totp,
  until,
} from './lib.mjs';
import { ask } from './questions.mjs';

const withChat = process.env.CHAT === 'true';
const admin = await until('admin login', () =>
  adminApi(process.env.MASTER_KEY, 'admin', 'admin'),
);
const modules = [
  ...['database', 'router', 'authentication', 'authorization', 'storage'],
  ...['email', 'sms', 'pushNotifications', ...(withChat ? ['chat'] : [])],
];
const serving = names =>
  until(`${names} to serve`, async () => {
    const list = (await ok(admin('GET', '/config/modules'))).modules;
    return names.every(name => list.some(m => m.moduleName === name && m.serving));
  });

// Settings
const settings = {
  authentication: {
    clients: { multipleUserSessions: true },
    teams: { enabled: true, allowAddWithoutInvite: true },
    twoFa: { enabled: true },
  },
  storage: { active: true, authorization: { enabled: true } },
  router: { rateLimit: { maxRequests: 500 } },
  email: {
    active: true,
    transport: 'sendgrid',
    sendingDomain: 'mail.example.com',
    transportSettings: { sendgrid: { apiKey: 'SG.upgrade-e2e' } },
  },
  sms: {
    active: true,
    providerName: 'messageBird',
    messageBird: { accessKeyId: 'upgrade-e2e', originatorName: 'Conduit' },
  },
};
await serving(['database', 'router', 'authentication', 'authorization']);
for (const [module, config] of Object.entries(settings)) {
  await until(`${module} settings`, () =>
    ok(admin('PATCH', `/config/${module}`, { config })),
  );
  // 0.16 can leave settings out of the database that are saved right after others
  await sleep(4000);
}
// 0.16 stores the first settings of `email` without starting it
await ok(admin('PATCH', '/config/email', { config: settings.email }));
await serving(modules);

// Schemas. `Note` is open, `Doc` belongs to users and teams, `Author` is only there for relations.
const on = { enabled: true, authenticated: true };
const open = { enabled: true, authenticated: false };
const crud = access => ({
  cms: {
    enabled: true,
    crudOperations: { create: access, read: access, update: access, delete: access },
  },
});
// The database hears of new authorization settings a moment after core
const schema = (name, fields, conduitOptions) =>
  until(`schema ${name}`, () =>
    ok(
      admin('POST', '/database/schemas', {
        name,
        fields,
        conduitOptions,
        timestamps: true,
      }),
    ),
  );
const author = await schema(
  'Author',
  { name: { type: 'String', required: true, unique: true } },
  crud(open),
);
await schema('Note', { title: { type: 'String', required: true } }, crud(open));
await schema(
  'Doc',
  {
    title: { type: 'String', required: true },
    text: 'String', // 0.16 on PostgreSQL has no routes for a schema with a field "body"
    views: { type: 'Number', default: 0 },
    draft: { type: 'Boolean', default: false },
    due: 'Date',
    state: { type: 'String', enum: ['new', 'done'] },
    tags: ['String'],
    extra: 'JSON',
    place: { city: { type: 'String' }, zip: { type: 'Number' } },
    author: { type: 'Relation', model: 'Author' },
    reviewers: [{ type: 'Relation', model: 'Author' }],
  },
  { ...crud(on), authorization: { enabled: true } },
);
const users = await ok(admin('GET', '/database/schemas?search=User&limit=50'));
const userSchema = users.schemas.find(s => s.name === 'User');
await ok(
  admin('POST', `/database/schemas/${userSchema._id}/extensions`, {
    fields: { nickname: { type: 'String' } },
  }),
);
await ok(
  admin('POST', '/database/customEndpoints', {
    name: 'authorsByName',
    operation: 0,
    selectedSchema: author._id,
    inputs: [{ name: 'name', type: 'String', location: 1 }],
    query: {
      AND: [
        {
          schemaField: 'name',
          operation: 0,
          comparisonField: { type: 'Input', value: 'name' },
        },
      ],
    },
  }),
);

// Everything below goes through a security client, as an app does
const app = await ok(
  admin('POST', '/router/security/client', { platform: 'ANDROID', alias: 'app' }),
);
const web = await ok(
  admin('POST', '/router/security/client', {
    platform: 'WEB',
    domain: '*.example.com',
    alias: 'web',
  }),
);
await ok(
  admin('PATCH', '/config/router', { config: { security: { clientValidation: true } } }),
);
const api = clientApi(app);
await until('client routes', async () => {
  const { paths } = await ok(api('GET', '/swagger.json'));
  return [
    '/authentication/teams/{teamId}/add',
    '/storage/file',
    '/database/Doc/{id}',
    '/database/function/authorsByName',
    '/pushNotifications/token',
    ...(withChat ? ['/chat/rooms'] : []),
  ].every(path => paths[path]);
});

const state = { withChat, app, web, users: {}, teams: {}, docs: {}, files: {} };
for (const name of ['owner', 'member', 'parent', 'stranger', 'twofa', 'blocked']) {
  const user = { email: `${name}@example.com`, password: `Pass-of-${name}-1` };
  const created = await ok(api('POST', '/authentication/local/new', { body: user }));
  const login = await ok(api('POST', '/authentication/local', { body: user }));
  state.users[name] = {
    ...user,
    id: created.user._id,
    token: login.accessToken,
    refreshToken: login.refreshToken,
  };
}
const { owner, member, parent, stranger, twofa, blocked } = state.users;
const indexRows = async () => {
  const rows = {};
  for (const name of ['ActorIndex', 'ObjectIndex']) {
    const page = `/database/schemas/${name}/query?skip=0&limit=5000`;
    rows[name] = (await ok(admin('POST', page, { query: {} }))).documents;
  }
  return rows;
};
/** Inherited access is written by jobs that nothing tells the end of: wait until they rest. */
const indexed = async () => {
  let before;
  for (let same = 0; same < 4; await sleep(1000)) {
    const ids = JSON.stringify(
      Object.values(await indexRows()).map(rows => rows.map(r => r._id).sort()),
    );
    same = ids === before ? same + 1 : 0;
    before = ids;
  }
};
const as = (user, method, path, body) =>
  ok(api(method, path, { token: user.token, body }));

await as(owner, 'PATCH', '/authentication/user', { userData: { nickname: 'Boss' } });
const enable = await as(twofa, 'PUT', '/authentication/twoFa/enable', {
  method: 'authenticator',
});
twofa.secret = decodeURIComponent(enable.result).match(/secret=(\w+)/)[1];
await as(twofa, 'POST', '/authentication/twoFa/enable/verify', {
  code: await totp(twofa.secret),
});
await ok(admin('POST', `/authentication/users/${blocked.id}/block`));

// `parent` owns a team above the team of `owner` and `member`
const team = (user, name, parentTeam) =>
  as(user, 'POST', '/authentication/teams', { name, parentTeam });
state.teams.above = (await team(parent, 'Above'))._id;
state.teams.below = (await team(parent, 'Below', state.teams.above))._id;
await indexed();
for (const [user, role] of [
  [owner, 'owner'],
  [member, 'member'],
]) {
  await until(`${role} of the team`, () =>
    as(parent, 'POST', `/authentication/teams/${state.teams.below}/add`, {
      userId: user.id,
      role,
    }),
  );
}
await indexed();

// Documents and files: private ones, and those of a team. Local storage of 0.16 has no public files.
const authors = [];
for (const name of ['Ann', 'Bob']) {
  authors.push((await ok(api('POST', '/database/Author', { body: { name } })))._id);
}
state.authors = authors;
await ok(api('POST', '/database/Note', { body: { title: 'open' } }));
const doc = title => ({
  title,
  text: `Text of ${title} — ünïcödé`,
  views: 12.5,
  draft: true,
  due: '2025-03-01T10:20:30.123Z',
  state: 'done',
  tags: ['a', 'b,c'],
  extra: { deep: { list: [1, 'x'], none: null } },
  place: { city: 'Athens', zip: 10551 },
  author: authors[0],
});
const file = name => ({
  name: `${name}.txt`,
  data: Buffer.from(`Content of ${name}`).toString('base64'),
  folder: name === 'loose' ? undefined : 'reports',
  container: 'conduit',
  mimeType: 'text/plain',
  isPublic: false,
});
for (const [name, user, scope] of [
  ['private', owner, ''],
  ['ofTeam', owner, `?scope=Team:${state.teams.below}`],
  ['ofTeamAbove', parent, `?scope=Team:${state.teams.above}`],
  ['loose', stranger, ''],
]) {
  const { _id } = await as(user, 'POST', `/database/Doc${scope}`, doc(name));
  // Not at once: with many relations 0.16.35 can stop its database module on PostgreSQL
  await until('the owner can change the document', () =>
    as(user, 'PATCH', `/database/Doc/${_id}`, { reviewers: authors }),
  );
  state.docs[name] = _id;
  state.files[name] = (await as(user, 'POST', `/storage/file${scope}`, file(name)))._id;
}

// A resource type of the app, with access that is inherited and access for everyone
await ok(
  admin('POST', '/authorization/resources', {
    name: 'Project',
    relations: { lead: ['User', 'Team'], guest: ['User'], parent: ['Project'] },
    permissions: {
      read: ['lead', 'guest', 'lead->read', 'parent->read'],
      edit: ['lead', 'lead->edit', 'parent->edit'],
      list: ['*'],
    },
  }),
);
const relate = (subject, relation, resource) =>
  ok(admin('POST', '/authorization/relations', { subject, relation, resource }));
await relate(`Team:${state.teams.above}`, 'lead', 'Project:root');
await relate('Project:root', 'parent', 'Project:child');
await relate('Project:child', 'parent', 'Project:unasked');
await relate(`User:${stranger.id}`, 'guest', 'Project:child');
const gone = await relate(`User:${member.id}`, 'lead', 'Project:child');
await indexed();
const granted = await indexRows();
const revoked = await admin('DELETE', `/authorization/relations/${gone._id}`);
if (revoked.status !== 200) {
  // On PostgreSQL 0.16.35 stops halfway: finish it, so that only `leftovers` has the rest
  const tuple = `${gone.subject}#${gone.relation}@${gone.resource}`;
  for (const row of (await indexRows()).ObjectIndex) {
    const isBase = row.entity === `${gone.resource}#lead` && !row.inheritanceTree?.length;
    if (!isBase && !row.inheritanceTree?.includes(tuple)) continue;
    await ok(admin('DELETE', `/database/schemas/ObjectIndex/docs/${row._id}`));
  }
}
await indexed();
const kept = new Set(
  Object.values(await indexRows()).flatMap(rows => rows.map(r => r._id)),
);
state.leftovers = Object.entries(granted).flatMap(([name, rows]) =>
  rows.filter(row => !kept.has(row._id)).map(row => [name, row]),
);

// Messages: templates, push tokens and chat
await ok(
  admin('POST', '/email/templates', {
    name: 'welcome',
    subject: 'Hello {{name}}',
    body: '<p>Hi {{name}}, {{{link}}}</p>',
    sender: 'noreply@example.com',
  }),
);
await as(owner, 'POST', '/pushNotifications/token', {
  token: 'device-of-owner',
  platform: 'ANDROID',
});
await as(owner, 'POST', '/pushNotifications/token', {
  token: 'browser-of-owner',
  platform: 'WEB',
});
if (withChat) {
  const room = await as(owner, 'POST', '/chat/rooms', {
    roomName: 'Upgrade',
    users: [member.id],
  });
  state.room = room.roomId;
  await sendMessage(app, owner.token, state.room, 'Hello from 0.16');
}

// A second admin, and a middleware that an admin added to a route
state.admin = { username: 'ops', password: 'Pass-of-ops-1' };
await ok(admin('POST', '/admins', state.admin));
await ok(
  admin('PATCH', '/router/patch-middleware?path=/database/Note&action=GET', {
    middlewares: ['authMiddleware'],
  }),
);
await sleep(1000);
await indexed();

const answers = await ask(admin, state);
save('state.json', state);
save('before.json', answers);

// The comparison is worth nothing if 0.16 refuses or allows everything
const expected = {
  'owner opens document ofTeam': true,
  'member opens document ofTeam': false,
  'parent downloads file ofTeam': true,
  'stranger downloads file ofTeam': false,
  'nobody opens document private': false,
};
for (const [question, allowed] of Object.entries(expected)) {
  assert.equal(answers[question] !== 'refused', allowed, question);
}
assert.equal(answers['stranger may read Project child'], true);
assert.equal(answers['member may read Project child'], false);
assert.deepEqual(answers['twofa logs in'], [200, ['accessToken', 'refreshToken']]);
assert.deepEqual(answers['middleware of the notes'].middlewares, ['authMiddleware']);
if (withChat) assert.deepEqual(answers['member reads the chat'], ['Hello from 0.16']);
console.log(`${Object.keys(answers).length} answers of 0.16 written down`);
