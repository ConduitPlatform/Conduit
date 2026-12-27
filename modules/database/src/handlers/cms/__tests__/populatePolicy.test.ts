import { describe, expect, it } from '@jest/globals';
import { assertPopulateAllowed, PopulateSchemaInfo } from '../populatePolicy.js';

const schemas: Record<string, PopulateSchemaInfo> = {
  Post: {
    name: 'Post',
    fields: {
      title: { type: 'String' },
      author: { type: 'Relation', model: 'User' },
      category: { type: 'Relation', model: 'Category' },
      tags: [{ type: 'Relation', model: 'Tag' }],
      missing: { type: 'Relation', model: 'Missing' },
      meta: { owner: { type: 'Relation', model: 'Category' }, label: { type: 'String' } },
    },
  },
  User: { name: 'User', fields: { email: 'String' } },
  Category: {
    name: 'Category',
    fields: { name: 'String', parent: { type: 'Relation', model: 'User' } },
  },
  Tag: { name: 'Tag', fields: { name: 'String' } },
};

const run = (populate: string[] | undefined) =>
  assertPopulateAllowed(populate, schemas.Post, name => schemas[name]);

describe('populatePolicy', () => {
  it('allows nothing-to-populate requests', () => {
    expect(() => run([])).not.toThrow();
    expect(() => run(undefined)).not.toThrow();
  });

  it('allows relation fields, including arrays and other modules', () => {
    expect(() => run(['category', 'author', 'tags'])).not.toThrow();
  });

  it('follows nested paths through relations and nested objects', () => {
    expect(() => run(['category.parent'])).not.toThrow();
    expect(() => run(['meta.owner'])).not.toThrow();
  });

  it('rejects unknown, non-relation and empty paths', () => {
    expect(() => run(['nope'])).toThrow();
    expect(() => run(['title'])).toThrow();
    expect(() => run(['meta.label'])).toThrow();
    expect(() => run([' '])).toThrow();
    expect(() => run(['category.nope'])).toThrow();
  });

  it('rejects relations to schemas that do not exist', () => {
    expect(() => run(['missing'])).toThrow();
  });

  it('rejects relations that are hidden from reads, also behind other ones', () => {
    const hidden = { type: 'Relation', model: 'User', select: false };
    const note: PopulateSchemaInfo = {
      name: 'Note',
      fields: {
        boss: hidden,
        pals: [hidden],
        fans: { type: [hidden] },
        crew: { type: ['Relation'], model: 'User', select: false },
        meta: { owner: hidden, author: { type: 'Relation', model: 'User' } },
      },
    };
    const link = { name: 'Link', fields: { note: { type: 'Relation', model: 'Note' } } };
    const lookup: Record<string, PopulateSchemaInfo> = { ...schemas, Note: note };
    const from = (root: PopulateSchemaInfo, path: string) => () =>
      assertPopulateAllowed([path], root, name => lookup[name]);
    for (const path of ['boss', 'pals', 'fans', 'crew', 'meta.owner']) {
      expect(from(note, path)).toThrow();
      expect(from(link, `note.${path}`)).toThrow();
    }
    expect(from(note, 'meta.author')).not.toThrow();
    expect(from(link, 'note')).not.toThrow();
  });

  it('follows extension fields that only exist in compiledFields', () => {
    const user: PopulateSchemaInfo = {
      name: 'User',
      fields: { email: 'String' },
      compiledFields: {
        email: 'String',
        tutor: {
          subjects: {
            type: [
              { subject: { type: 'Relation', model: 'Category' }, grades: ['String'] },
            ],
          },
        },
      },
    };
    const lookup: Record<string, PopulateSchemaInfo> = { ...schemas, User: user };
    const fromUser = (populate: string[]) =>
      assertPopulateAllowed(populate, user, name => lookup[name]);
    expect(() => fromUser(['tutor.subjects.subject'])).not.toThrow();
    expect(() =>
      assertPopulateAllowed(
        ['author.tutor.subjects.subject'],
        schemas.Post,
        name => lookup[name],
      ),
    ).not.toThrow();
    expect(() => fromUser(['tutor.nope'])).toThrow();
  });
});
