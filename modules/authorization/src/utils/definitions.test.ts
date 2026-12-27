import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ObjectIndex, ResourceDefinition } from '../models/index.js';
import { isGiven, mayHideOthers, parseRelationTuple } from './definitions.js';
import { constructObjectIndex } from './index.js';

const define = (
  types: Record<string, [Record<string, string[]>, Record<string, string[]>]>,
) =>
  new Map(
    Object.entries(types).map(([name, [relations, permissions]]) => [
      name,
      { name, relations, permissions } as unknown as ResourceDefinition,
    ]),
  );

const DEFINITIONS = define({
  User: [{}, {}],
  Team: [{ member: ['User'] }, { read: ['member'], edit: [] }],
  Folder: [
    { parent: ['Team', 'Folder'], viewer: ['User'] },
    { read: ['viewer', 'parent->read'], edit: ['viewer'] },
  ],
  Doc: [{ folder: ['Folder'] }, { read: ['folder->read'], edit: ['folder->edit'] }],
  News: [{}, { read: ['*'] }],
  Page: [{ on: ['*'] }, { read: ['on->read'] }],
});
const TEAM_FOLDER = 'Team:t#parent@Folder:f';
const FOLDER_DOC = 'Folder:f#folder@Doc:d';

const given = (
  subject: string,
  entity: string,
  inheritanceTree: string[],
  definitions = DEFINITIONS,
) => isGiven({ subject, entity, inheritanceTree }, definitions);

describe('isGiven', () => {
  it('follows a complete path', () => {
    assert.ok(given('Folder:f#read', 'Folder:f#viewer', []));
    assert.ok(given('Doc:d#read', 'Folder:f#viewer', [FOLDER_DOC]));
    assert.ok(given('Doc:d#read', 'Team:t#member', [TEAM_FOLDER, FOLDER_DOC]));
  });

  it('refuses what one definition on the path does not pass on', () => {
    assert.ok(!given('Folder:f#read', 'Folder:f#owner', []));
    assert.ok(!given('Doc:d#edit', 'Team:t#member', [TEAM_FOLDER, FOLDER_DOC]));
    assert.ok(!given('Doc:d#read', 'Folder:f#viewer', ['Folder:f#other@Doc:d']));
    assert.ok(!given('Doc:d#delete', 'Folder:f#viewer', [FOLDER_DOC]));
  });

  it('refuses everything through a type that is not defined', () => {
    const definitions = new Map(DEFINITIONS);
    definitions.delete('Folder');
    assert.ok(!given('Folder:f#read', 'Folder:f#viewer', [], definitions));
    assert.ok(!given('Doc:d#read', 'Folder:f#viewer', [FOLDER_DOC], definitions));
    const path = [TEAM_FOLDER, FOLDER_DOC];
    assert.ok(!given('Doc:d#read', 'Team:t#member', path, definitions));
  });

  it('finds out where public access comes from', () => {
    assert.ok(given('News:n#read', '*', []));
    assert.ok(!given('Doc:d#read', '*', []));
    assert.ok(given('Page:p#read', '*', ['News:n#on@Page:p']));
    assert.ok(!given('Page:p#read', '*', ['Doc:d#on@Page:p']));
  });

  it('keeps a row of earlier versions unless no types can give it', () => {
    // the end, the middle, the beginning, or all of the path is missing
    assert.ok(given('Doc:d#read', 'Team:t#member', [TEAM_FOLDER]));
    assert.ok(
      given('Doc:d#read', 'Team:t#member', ['Team:t#parent@Folder:g', FOLDER_DOC]),
    );
    assert.ok(given('Doc:d#read', 'Team:t#member', [FOLDER_DOC]));
    assert.ok(given('Doc:d#read', 'Team:t#member', []));
    assert.ok(given('Page:p#read', 'Team:t#member', []));

    assert.ok(!given('Doc:d#edit', 'Team:t#member', [TEAM_FOLDER]));
    assert.ok(!given('Doc:d#edit', 'Team:t#member', []));
    const definitions = new Map(DEFINITIONS);
    definitions.delete('Folder');
    assert.ok(!given('Doc:d#read', 'Team:t#member', [FOLDER_DOC], definitions));
    assert.ok(!given('Doc:d#read', 'Team:t#member', [], definitions));
  });

  it('keeps what grants nothing and what it cannot read', () => {
    const hook = { subject: 'Doc:d#edit', entity: 'Folder:f->x', relation: '->x' };
    assert.ok(isGiven({ ...hook, inheritanceTree: [FOLDER_DOC] }, DEFINITIONS));
    assert.ok(given('Doc:d#edit', 'Team:t#member', ['?']));
  });

  it('reads the rows that index jobs write, whatever the ids contain', () => {
    const [folder, doc] = ['Folder:a#b@c', 'Doc:x@y#z'];
    const row = constructObjectIndex(doc, 'read', 'viewer', folder, [
      `${folder}#folder@${doc}`,
    ]);
    assert.ok(isGiven(row, DEFINITIONS));
    const without = define({ Folder: [{}, {}], Doc: [{}, { read: ['folder->read'] }] });
    assert.ok(!isGiven(row, without));
  });
});

describe('mayHideOthers', () => {
  const check = (row: object) => mayHideOthers(row as ObjectIndex, DEFINITIONS);
  const row = {
    ...constructObjectIndex('Doc:d', 'read', 'member', 'Team:t', [
      TEAM_FOLDER,
      FOLDER_DOC,
    ]),
    entityPermission: 'read',
  };

  it('is not true for the rows of this version', () => {
    assert.ok(!check(row));
    assert.ok(!check(constructObjectIndex('Doc:d', 'read', 'owner', 'Doc:d', [])));
    const hook = { entity: 'Folder:f->read', relation: '->read' };
    assert.ok(!check({ ...row, ...hook, inheritanceTree: [FOLDER_DOC] }));
    assert.ok(!check({ ...row, entity: '*', inheritanceTree: [FOLDER_DOC] }));
  });

  it('is true for those of earlier versions', () => {
    for (const inheritanceTree of [[TEAM_FOLDER], [FOLDER_DOC], [], ['?']]) {
      assert.ok(check({ ...row, inheritanceTree }), inheritanceTree.join());
    }
    assert.ok(check({ ...row, entityPermission: undefined }));
    assert.ok(check({ ...row, entity: 'Team:t2#member' }));
  });

  it('is true for inherited public access to what is public itself', () => {
    const definitions = define({ Doc: [{ folder: ['Folder'] }, { read: ['*'] }] });
    const inherited = { ...row, entity: '*', inheritanceTree: [FOLDER_DOC] };
    assert.ok(mayHideOthers(inherited, definitions));
  });
});

describe('parseRelationTuple', () => {
  it('reads ids that contain # and @, unless there is more than one way', () => {
    assert.deepEqual(parseRelationTuple('Doc:a#b@c#owner@File:x#y@z'), {
      subject: 'Doc:a#b@c',
      relation: 'owner',
      object: 'File:x#y@z',
    });
    assert.equal(parseRelationTuple('A:1#b@C:1#d@E:1'), undefined);
    assert.equal(parseRelationTuple('A:1'), undefined);
  });
});
