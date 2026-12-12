import {
  dropRedundantUniqueSql,
  selectRedundantUniques,
  UniqueIndexInfo,
} from '../uniqueDedupe.js';

const idx = (over: Partial<UniqueIndexInfo>): UniqueIndexInfo => ({
  table: 'Users',
  name: 'Users_email_key',
  columns: ['email'],
  primary: false,
  isConstraint: true,
  backsForeignKey: false,
  ...over,
});

describe('selectRedundantUniques', () => {
  it('keeps the un-suffixed original and drops the generated copies', () => {
    const result = selectRedundantUniques([
      idx({ name: 'Users_email_key2' }),
      idx({ name: 'Users_email_key' }),
      idx({ name: 'Users_email_key1' }),
      idx({ name: 'Users_email_key10' }),
    ]);
    expect(result.map(r => r.name)).toEqual([
      'Users_email_key1',
      'Users_email_key10',
      'Users_email_key2',
    ]);
    expect(result.every(r => r.keptName === 'Users_email_key')).toBe(true);
  });

  it('handles MySQL style names', () => {
    const result = selectRedundantUniques([
      idx({ name: 'email_3', isConstraint: false }),
      idx({ name: 'email', isConstraint: false }),
      idx({ name: 'email_2', isConstraint: false }),
    ]);
    expect(result.map(r => r.name)).toEqual(['email_2', 'email_3']);
  });

  it('does nothing without duplicates and never returns the only unique of a column set', () => {
    expect(selectRedundantUniques([idx({})])).toEqual([]);
    expect(
      selectRedundantUniques([
        idx({}),
        idx({ name: 'Users_name_key', columns: ['name'] }),
      ]),
    ).toEqual([]);
  });

  it('never touches a primary key and drops uniques duplicating it', () => {
    const pk = idx({ name: 'Users_pkey', columns: ['id'], primary: true });
    const dup = idx({ name: 'Users_id_key', columns: ['id'] });
    const result = selectRedundantUniques([dup, pk]);
    expect(result).toEqual([
      {
        table: 'Users',
        name: 'Users_id_key',
        isConstraint: true,
        keptName: 'Users_pkey',
      },
    ]);
    expect(selectRedundantUniques([pk])).toEqual([]);
  });

  it('keeps indexes a foreign key depends on, even when not the shortest name', () => {
    const result = selectRedundantUniques([
      idx({ name: 'Users_email_key' }),
      idx({ name: 'Users_email_key1', backsForeignKey: true }),
      idx({ name: 'Users_email_key2' }),
    ]);
    expect(result.map(r => r.name)).toEqual(['Users_email_key', 'Users_email_key2']);
    expect(result.every(r => r.keptName === 'Users_email_key1')).toBe(true);
  });

  it('keeps explicitly declared names, and everything else in the group is redundant', () => {
    const result = selectRedundantUniques(
      [
        idx({ name: 'Users_email_key' }),
        idx({ name: 'unique_email_idx', isConstraint: false }),
        idx({ name: 'Users_email_key1' }),
      ],
      new Set(['unique_email_idx']),
    );
    expect(result.map(r => r.name)).toEqual(['Users_email_key', 'Users_email_key1']);
    expect(result.every(r => r.keptName === 'unique_email_idx')).toBe(true);
  });

  it('never drops any of several protected duplicates', () => {
    const result = selectRedundantUniques(
      [idx({ name: 'a' }), idx({ name: 'b' }), idx({ name: 'c' })],
      new Set(['a', 'b']),
    );
    expect(result.map(r => r.name)).toEqual(['c']);
  });

  it('treats different column order, column sets and tables separately', () => {
    expect(
      selectRedundantUniques([
        idx({ name: 'ab', columns: ['a', 'b'] }),
        idx({ name: 'ba', columns: ['b', 'a'] }),
        idx({ name: 'a', columns: ['a'] }),
        idx({ name: 'Other_email_key', table: 'Other' }),
      ]),
    ).toEqual([]);
    expect(
      selectRedundantUniques([
        idx({ name: 'ab', columns: ['a', 'b'] }),
        idx({ name: 'ab_2', columns: ['a', 'b'] }),
      ]).map(r => r.name),
    ).toEqual(['ab_2']);
  });

  it('is idempotent: applying the result leaves nothing to drop', () => {
    const all = [
      idx({ name: 'Users_email_key' }),
      idx({ name: 'Users_email_key1' }),
      idx({ name: 'Users_email_key2' }),
    ];
    const dropped = new Set(selectRedundantUniques(all).map(r => r.name));
    expect(selectRedundantUniques(all.filter(i => !dropped.has(i.name)))).toEqual([]);
  });
});

describe('dropRedundantUniqueSql', () => {
  const base = { table: 'Users', name: 'Users_email_key1', keptName: 'x' };
  it('drops Postgres constraints and indexes with quoting', () => {
    expect(
      dropRedundantUniqueSql('postgres', { ...base, isConstraint: true }, 'public'),
    ).toBe('ALTER TABLE "public"."Users" DROP CONSTRAINT "Users_email_key1"');
    expect(
      dropRedundantUniqueSql('postgres', { ...base, isConstraint: false }, 'public'),
    ).toBe('DROP INDEX "public"."Users_email_key1"');
  });
  it('drops MySQL/MariaDB indexes', () => {
    expect(
      dropRedundantUniqueSql('mysql', { ...base, name: 'email_2', isConstraint: false }),
    ).toBe('ALTER TABLE `Users` DROP INDEX `email_2`');
  });
  it('escapes identifiers', () => {
    expect(
      dropRedundantUniqueSql('postgres', { ...base, name: 'a"b', isConstraint: true }),
    ).toBe('ALTER TABLE "Users" DROP CONSTRAINT "a""b"');
  });
});
