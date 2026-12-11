import { describe, expect, it } from '@jest/globals';
import { getPostgresAccessListQuery, getSQLAccessListQuery } from '../index.js';

describe('SQL literal escaping in access list queries', () => {
  it('doubles backslashes for MySQL and MariaDB literals', () => {
    for (const dialect of ['mysql', 'mariadb'] as const) {
      const query = getSQLAccessListQuery(
        'cnd_team',
        'User:C:\\temp',
        'Team',
        'trips_read',
        dialect,
      );
      expect(query).toContain("subject = 'User:C:\\\\temp'");
    }
  });

  it('uses MySQL-style backslash escaping when no dialect is given', () => {
    const query = getSQLAccessListQuery('cnd_team', 'User:trail\\', 'Team', 'read');
    expect(query).toContain("ai.subject = 'User:trail\\\\'");
  });

  it('leaves backslashes unchanged for sqlite and PostgreSQL literals', () => {
    const sqlite = getSQLAccessListQuery(
      'cnd_team',
      'User:C:\\temp',
      'Team',
      'read',
      'sqlite',
    );
    const postgres = getPostgresAccessListQuery(
      'cnd_team',
      'User:C:\\temp',
      'Team',
      'read',
    );
    expect(sqlite).toContain("subject = 'User:C:\\temp'");
    expect(postgres).toContain("p.subject = 'User:C:\\temp'");
  });

  it('still doubles single quotes for every dialect', () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const query =
        dialect === 'postgres'
          ? getPostgresAccessListQuery('cnd_team', "O'Brien:1", 'Team', 'read')
          : getSQLAccessListQuery('cnd_team', "O'Brien:1", 'Team', 'read', dialect);
      expect(query).toContain("'O''Brien:1'");
    }
  });

  it('rejects values containing NUL characters for every dialect', () => {
    expect(() =>
      getSQLAccessListQuery('cnd_team', 'User:1\0', 'Team', 'read', 'mysql'),
    ).toThrow('SQL literal values must not contain NUL characters');
    expect(() => getSQLAccessListQuery('cnd_team', 'User:1', 'Team\0', 'read')).toThrow(
      'SQL literal values must not contain NUL characters',
    );
    expect(() =>
      getPostgresAccessListQuery('cnd_team', 'User:1', 'Team', 'read\0'),
    ).toThrow('SQL literal values must not contain NUL characters');
  });
});
