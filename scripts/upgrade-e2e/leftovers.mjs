// Puts back the index rows of a relation that was revoked, which older versions of 0.16
// could leave behind: a user keeps access that they should not have.
import assert from 'node:assert/strict';
import { adminApi, load, ok, until } from './lib.mjs';

const { leftovers, users } = load('state.json');
const admin = await until('the database module', () =>
  adminApi(process.env.MASTER_KEY, 'admin', 'admin'),
);
assert.ok(leftovers.length > 0);
// what the database gives to a new row by itself
const generated = ['_id', 'createdAt', 'updatedAt', '__v'];
for (const [name, row] of leftovers) {
  const inputDocument = Object.fromEntries(
    Object.entries(row).filter(([field]) => !generated.includes(field)),
  );
  await until('the routes of the database module', () =>
    ok(admin('POST', `/database/schemas/${name}/docs`, { inputDocument })),
  );
}
// not a resource of questions.mjs, whose answers are cached for a minute
const query = new URLSearchParams({
  subject: `User:${users.member.id}`,
  permission: 'read',
  resource: 'Project:unasked',
});
const { allowed } = await until('the authorization module', () =>
  ok(admin('GET', `/authorization/permissions/can?${query}`)),
);
assert.equal(allowed, true, 'the rows give access on 0.16');
