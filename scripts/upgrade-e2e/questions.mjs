// The questions that both versions have to answer in the same way: { question: answer }.
import { adminLogin, clientApi, logIn, ok } from './lib.mjs';

const ACTIONS = {
  Doc: ['read', 'edit', 'delete'],
  File: ['read', 'edit', 'delete'],
  Team: ['read', 'edit', 'invite', 'viewMembers', 'manageMembers', 'viewSubTeams'],
  Project: ['read', 'edit', 'list'],
};

const SETTINGS = [
  ...['authentication', 'authorization', 'storage', 'router', 'chat'],
  ...['email', 'sms', 'pushNotifications'],
];

/** Only what a comparison needs: what a new version may add or change is left out. */
const pick = (object, keys) =>
  Object.fromEntries(keys.map(key => [key, object[key] ?? null]));
const leaves = (object, path = []) =>
  Object.entries(object).flatMap(([key, value]) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? leaves(value, [...path, key])
      : [[[...path, key].join('.'), value]],
  );
const isToken = key => key === 'accessToken' || key === 'refreshToken';
const by = key => (a, b) => (a[key] < b[key] ? -1 : 1);

/** Every permission of every user and team, asked directly. */
export async function askPermissions(admin, { users, teams, docs, files }) {
  const answers = {};
  const subjects = {
    ...Object.fromEntries(Object.entries(users).map(([n, u]) => [n, `User:${u.id}`])),
    ...Object.fromEntries(Object.entries(teams).map(([n, id]) => [n, `Team:${id}`])),
  };
  const resources = [
    ...Object.entries(docs).map(([name, id]) => ['Doc', name, id]),
    ...Object.entries(files).map(([name, id]) => ['File', name, id]),
    ...Object.entries(teams).map(([name, id]) => ['Team', name, id]),
    ...['root', 'child'].map(id => ['Project', id, id]),
  ];
  for (const [subjectName, subject] of Object.entries(subjects)) {
    for (const [type, name, id] of resources) {
      await Promise.all(
        ACTIONS[type].map(async permission => {
          const query = new URLSearchParams({
            subject,
            permission,
            resource: `${type}:${id}`,
          });
          const res = await ok(admin('GET', `/authorization/permissions/can?${query}`));
          answers[`${subjectName} may ${permission} ${type} ${name}`] = res.allowed;
        }),
      );
    }
  }
  return answers;
}

/** What a user, or nobody, gets from the client API. */
async function askAsUser(get, name, state, answers) {
  const { teams, docs, files } = state;
  const me = await get('/authentication/user');
  answers[`${name} is`] = [me.body.email, me.body.nickname, me.body.isVerified];
  // One by one before the list: 0.16 on MongoDB cannot create the view of a user twice at once
  for (const [title, id] of Object.entries(docs)) {
    const res = await get(`/database/Doc/${id}?populate=author&populate=reviewers`);
    answers[`${name} opens document ${title}`] =
      res.status === 200 ? res.body : 'refused';
  }
  const list = await get('/database/Doc?skip=0&limit=50&sort=title');
  answers[`${name} lists documents`] =
    list.body.documents?.map(d => d.title) ?? list.status;
  for (const [title, id] of Object.entries(files)) {
    const res = await get(`/storage/file/data/${id}`);
    answers[`${name} downloads file ${title}`] =
      res.status === 200 ? Buffer.from(res.body.data, 'base64').toString() : 'refused';
  }
  const own = await get('/authentication/teams?skip=0&limit=50');
  answers[`${name} is in teams`] = own.body.teams?.map(t => t.name).sort() ?? own.status;
  for (const [team, id] of Object.entries(teams)) {
    const res = await get(`/authentication/teams/${id}/members?skip=0&limit=50`);
    answers[`${name} sees members of ${team}`] =
      res.body.members?.map(m => `${m.email} ${m.role}`).sort() ?? 'refused';
  }
  answers[`${name} lists notes`] = (await get('/database/Note?skip=0&limit=5')).status;
  const inbox = await get('/pushNotifications/notifications?skip=0&limit=5');
  answers[`${name} reads the push notifications`] = [inbox.status, inbox.body.count];
  if (state.withChat) {
    const chat = await get(`/chat/messages?skip=0&limit=50&roomId=${state.room}`);
    answers[`${name} reads the chat`] =
      chat.body.messages?.map(m => m.message) ?? 'refused';
  }
}

/** What administrators see. */
async function askAsAdmin(admin, state, answers) {
  const schemas = (await ok(admin('GET', '/database/schemas?skip=0&limit=100'))).schemas;
  for (const name of ['Author', 'Note', 'Doc', 'User']) {
    const schema = schemas.find(s => s.name === name);
    answers[`schema ${name}`] = {
      fields: name === 'User' ? Object.keys(schema.extensions[0].fields) : schema.fields,
      cms: schema.modelOptions.conduit.cms,
      authorization: schema.modelOptions.conduit.authorization,
    };
  }
  const kept = {
    Author: null, // everything
    Note: null,
    Doc: null,
    User: ['_id', 'email', 'nickname', 'isVerified', 'hasTwoFA', 'twoFaMethod', 'active'],
    Team: ['_id', 'name', 'parentTeam', 'isDefault'],
    File: ['_id', 'name', 'folder', 'container', 'isPublic', 'mimeType', 'size'],
    _StorageFolder: ['_id', 'name', 'container', 'isPublic'],
    _StorageContainer: ['_id', 'name', 'isPublic'],
    NotificationToken: ['_id', 'userId', 'token', 'platform'],
  };
  for (const [name, keys] of Object.entries(kept)) {
    const page = `/database/schemas/${name}/query?skip=0&limit=50&sort=_id`;
    const { documents } = await ok(admin('POST', page, { query: {} }));
    answers[`stored: ${name}`] = keys ? documents.map(d => pick(d, keys)) : documents;
  }
  const { templateDocuments } = await ok(
    admin('GET', '/email/templates?skip=0&limit=50'),
  );
  answers['email templates'] = templateDocuments
    .map(t => pick(t, ['_id', 'name', 'subject', 'body', 'sender', 'variables']))
    .sort(by('name'));
  const clients = await ok(admin('GET', '/router/security/client'));
  answers['security clients'] = clients.clients
    .map(c => pick(c, ['clientId', 'platform', 'domain', 'alias']))
    .sort(by('alias'));
  answers['middleware of the notes'] = await ok(
    admin('GET', '/router/route-middlewares?path=/database/Note&action=GET'),
  );
  const relations = await ok(admin('GET', '/authorization/relations?skip=0&limit=500'));
  answers['relations'] = relations.relations.map(r => r.computedTuple).sort();
  const { config } = await ok(admin('GET', '/config'));
  for (const module of SETTINGS) {
    const settings = config.modules[module] ?? config.modules.communications?.[module];
    for (const [key, value] of leaves(settings ?? {}))
      answers[`setting ${module}.${key}`] = value;
  }
  const admins = await ok(admin('GET', '/admins?skip=0&limit=50'));
  answers['admins'] = admins.admins.map(a => a.username).sort();
  const ops = await adminLogin(process.env.MASTER_KEY, 'ops', state.admin.password);
  answers['the second admin logs in'] = ops.status;
}

/** Logs in 13 times, and 0.17 accepts 30 logins in 15 minutes from one address. */
export async function ask(admin, state) {
  const { users } = state;
  const api = clientApi(state.app);
  const answers = await askPermissions(admin, state);

  // Logins, and what everyone gets from the client API
  for (const [name, user] of Object.entries({ ...users, nobody: undefined })) {
    let token;
    if (user) {
      const login = await logIn(api, user);
      token = login.body.accessToken;
      const wrong = await logIn(api, { ...user, password: 'wrong' });
      answers[`${name} logs in`] = [
        login.status,
        Object.keys(login.body).filter(isToken),
      ];
      answers[`${name} logs in with a wrong password`] = wrong.status;
    }
    const get = path => api('GET', path, { token });
    await askAsUser(get, name, state, answers);
  }
  answers['custom endpoint'] = (
    await ok(api('GET', '/database/function/authorsByName?name=Ann'))
  ).map(a => a.name);

  // Security clients
  for (const [name, client] of Object.entries({
    'the app': state.app,
    'the app with a wrong secret': { ...state.app, clientSecret: 'x' },
    'no client': undefined,
  })) {
    answers[`login through ${name}`] = (
      await logIn(clientApi(client), users.owner)
    ).status;
  }

  await askAsAdmin(admin, state, answers);
  return answers;
}
