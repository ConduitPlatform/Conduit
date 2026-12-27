import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Job } from 'bullmq';
import { IndexController } from '../../controllers/index.js';
import {
  ActorIndex,
  ObjectIndex,
  Relationship,
  ResourceDefinition,
} from '../../models/index.js';
import { FakeStore } from '../../__tests__/support/fakeStore.js';
import { computeRelationTuple, constructObjectIndex } from '../../utils/index.js';
import {
  createProcessPossibleConnectionsProcessor,
  ProcessPossibleConnectionsWorkerData,
} from '../processPossibleConnections.js';

const DEFINITIONS: Record<string, { permissions: Record<string, string[]> }> = {
  Library: { permissions: { read: ['owner->read'] } },
  Org: { permissions: { read: ['owner'], edit: ['owner'] } },
  Team: { permissions: { read: ['owner', 'readAll'], edit: ['owner'] } },
  ScheduledSessions: { permissions: { read: ['owner', 'owner->read'] } },
  Session: { permissions: { read: ['owner', 'owner->read'] } },
  Folder: { permissions: { read: ['owner', 'owner->read'] } },
  File: { permissions: { read: ['owner', 'owner->read'] } },
};

const ORG = 'Org:o';
const TEAM = 'Team:fam';
const SCHEDULE = 'ScheduledSessions:x';
const SESSION = 'Session:s';

describe('processPossibleConnections', () => {
  const store = new FakeStore();
  const relationships = new FakeStore();
  const definitions = structuredClone(DEFINITIONS);
  const process = createProcessPossibleConnectionsProcessor();
  /** Stores `subject owner object`, and runs its job. */
  const own = (subject: string, object: string) => {
    const computedTuple = computeRelationTuple(subject, 'owner', object);
    relationships.seed([{ subject, relation: 'owner', resource: object, computedTuple }]);
    return process({
      data: { object, subject, relation: 'owner' },
    } as Job<ProcessPossibleConnectionsWorkerData>);
  };
  /** J1: the family team becomes owner of the schedule. */
  const teamOwnsSchedule = () => own(TEAM, SCHEDULE);
  /** J3: the schedule becomes owner of the session (a scoped create). */
  const scheduleOwnsSession = () => own(SCHEDULE, SESSION);
  /** The org becomes owner of the family team. */
  const orgOwnsTeam = () => own(ORG, TEAM);

  const keysOf = (rows: Partial<ObjectIndex>[]) =>
    rows.map(r => `${r.subject}|${r.entity}|${(r.inheritanceTree ?? []).join(',')}`);

  const teamEntitiesOnSession = () =>
    store
      .entitiesOf(`${SESSION}#read`)
      .filter(row => row.entity?.startsWith('Team:'))
      .map(row => ({
        entity: row.entity,
        relation: row.relation,
        inheritanceTree: row.inheritanceTree,
      }))
      .sort((a, b) => a.entity!.localeCompare(b.entity!));

  const teamEntitiesOnSchedule = () =>
    store
      .entitiesOf(`${SCHEDULE}#read`)
      .filter(row => row.entity?.startsWith('Team:'))
      .map(row => row.entity);

  const expectedTeamEntities = [
    {
      entity: `${TEAM}#owner`,
      relation: 'owner',
      inheritanceTree: [`${TEAM}#owner@${SCHEDULE}`, `${SCHEDULE}#owner@${SESSION}`],
    },
    {
      entity: `${TEAM}#readAll`,
      relation: 'readAll',
      inheritanceTree: [`${TEAM}#owner@${SCHEDULE}`, `${SCHEDULE}#owner@${SESSION}`],
    },
  ];

  beforeEach(() => {
    store.rows = [];
    store.afterFind = async () => {};
    relationships.rows = [];
    relationships.reads = [];
    relationships.afterFind = async () => {};
    Object.assign(definitions, structuredClone(DEFINITIONS));
    // Base rows constructRelationIndex writes synchronously before queueing each job.
    store.seed([
      constructObjectIndex(ORG, 'read', 'owner', ORG, []),
      constructObjectIndex(TEAM, 'read', 'owner', TEAM, []),
      constructObjectIndex(TEAM, 'read', 'readAll', TEAM, []),
      constructObjectIndex(SCHEDULE, 'read', 'owner', SCHEDULE, []),
      constructObjectIndex(SESSION, 'read', 'owner', SESSION, []),
    ]);
    jest
      .spyOn(ObjectIndex, 'getInstance')
      .mockReturnValue(store as unknown as ObjectIndex);
    jest.spyOn(ResourceDefinition, 'getInstance').mockReturnValue({
      findMany: async ({ name }: { name?: { $in: string[] } }) =>
        (name?.$in ?? Object.keys(definitions)).map(type => ({
          name: type,
          relations: { owner: ['*'] },
          ...definitions[type],
        })),
    } as unknown as ResourceDefinition);
    jest
      .spyOn(Relationship, 'getInstance')
      .mockReturnValue(relationships as unknown as Relationship);
    IndexController.getInstance({} as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('gives the session the team entities when the team job runs first', async () => {
    await teamOwnsSchedule();
    await scheduleOwnsSession();

    expect(teamEntitiesOnSession()).toEqual(expectedTeamEntities);
  });

  it('pushes the team entities down when the team job runs after the session was indexed', async () => {
    await scheduleOwnsSession();
    await teamOwnsSchedule();

    expect(teamEntitiesOnSession()).toEqual(expectedTeamEntities);
  });

  it('gives the session the team entities when both jobs run at once', async () => {
    await Promise.all([scheduleOwnsSession(), teamOwnsSchedule()]);

    expect(teamEntitiesOnSession()).toEqual(expectedTeamEntities);
  });

  it('reaches an object below one that only inherits', async () => {
    const library = 'Library:l';
    await own(library, SESSION);
    expect(store.entitiesOf(`${SESSION}#read`)).toHaveLength(1); // its own
    await own(TEAM, library);

    const path = [`${TEAM}#owner@${library}`, `${library}#owner@${SESSION}`];
    expect(teamEntitiesOnSession()).toEqual(
      expectedTeamEntities.map(entity => ({ ...entity, inheritanceTree: path })),
    );
  });

  it('marks the session row with the schedule permission it came from', async () => {
    await scheduleOwnsSession();

    const fromSchedule = store
      .entitiesOf(`${SESSION}#read`)
      .filter(row => row.entity === `${SCHEDULE}#owner`);
    expect(fromSchedule).toHaveLength(1);
    expect(fromSchedule[0]?.entityPermission).toBe('read');
  });

  it('pushes a parent added last through every hop in the normal job order', async () => {
    definitions.Team = { permissions: { read: ['owner', 'readAll', 'owner->read'] } };
    await teamOwnsSchedule();
    await scheduleOwnsSession();
    await orgOwnsTeam();

    const orgOnSession = store
      .entitiesOf(`${SESSION}#read`)
      .filter(row => row.entity?.startsWith('Org:'))
      .map(row => ({
        entity: row.entity,
        relation: row.relation,
        tree: row.inheritanceTree,
      }));
    expect(orgOnSession).toEqual([
      {
        entity: `${ORG}#owner`,
        relation: 'owner',
        tree: [
          `${ORG}#owner@${TEAM}`,
          `${TEAM}#owner@${SCHEDULE}`,
          `${SCHEDULE}#owner@${SESSION}`,
        ],
      },
    ]);
  });

  it('upgrades a pre-existing unmarked session row so later parents reach it', async () => {
    // As written before the marker was kept.
    store.seed([
      {
        ...constructObjectIndex(SESSION, 'read', 'owner', SCHEDULE, [
          `${SCHEDULE}#owner@${SESSION}`,
        ]),
      },
    ]);

    await scheduleOwnsSession(); // a re-index
    const fromSchedule = store
      .entitiesOf(`${SESSION}#read`)
      .filter(row => row.entity === `${SCHEDULE}#owner`);
    expect(fromSchedule).toHaveLength(1);
    expect(fromSchedule[0]?.entityPermission).toBe('read');

    await teamOwnsSchedule();
    expect(teamEntitiesOnSession()).toEqual(expectedTeamEntities);
  });

  it('leaves one copy when two jobs insert the same rows at once', async () => {
    // Hold every job at its existence check until both have read, so both see the
    // rows as missing and both insert them.
    let arrived = 0;
    let releaseAll!: () => void;
    const bothRead = new Promise<void>(resolve => (releaseAll = resolve));
    store.afterFind = async query => {
      if (!('$and' in query) || arrived >= 2) return;
      arrived++;
      if (arrived === 2) releaseAll();
      await bothRead;
    };

    await Promise.all([scheduleOwnsSession(), scheduleOwnsSession()]);

    const keys = keysOf(store.rows);
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('propagates through same-type nesting (Folder in Folder)', async () => {
    const OUTER = 'Folder:a';
    const INNER = 'Folder:b';
    const FILE = 'File:f';
    store.seed([
      constructObjectIndex(OUTER, 'read', 'owner', OUTER, []),
      constructObjectIndex(INNER, 'read', 'owner', INNER, []),
      constructObjectIndex(FILE, 'read', 'owner', FILE, []),
    ]);

    await own(INNER, FILE);
    await own(OUTER, INNER);

    const outerOnFile = store
      .entitiesOf(`${FILE}#read`)
      .filter(row => row.entity === `${OUTER}#owner`)
      .map(row => ({ relation: row.relation, tree: row.inheritanceTree }));
    expect(outerOnFile).toEqual([
      { relation: 'owner', tree: [`${OUTER}#owner@${INNER}`, `${INNER}#owner@${FILE}`] },
    ]);
  });

  it('keeps one marker per inheriting action', async () => {
    // X#read is reached through both owner->read and owner->edit on its owner team.
    definitions.ScheduledSessions = {
      permissions: { read: ['owner->read', 'owner->edit'] },
    };
    await teamOwnsSchedule();
    const markers = store
      .entitiesOf(`${SCHEDULE}#read`)
      .filter(row => row.entity === `${TEAM}#owner`)
      .map(row => row.entityPermission)
      .sort();
    expect(markers).toEqual(['edit', 'read']);
  });

  it('ends when relations go round in a circle', async () => {
    const all = ['Folder:a', 'Folder:b', 'Folder:c'];
    for (const [i, folder] of all.entries()) await own(folder, all[(i + 1) % 3]);

    for (const [i, folder] of all.entries()) {
      const owners = store.entitiesOf(`${folder}#read`).map(row => row.entity);
      const others = [all[(i + 1) % 3], all[(i + 2) % 3]];
      expect(owners.sort()).toEqual(others.map(other => `${other}#owner`).sort());
    }
  });

  it('removes what it wrote when the relation is deleted meanwhile', async () => {
    let reads = 0;
    // the first read is the check before writing; the relation goes after it
    relationships.afterFind = async () => {
      if (++reads === 1) relationships.rows = [];
    };
    const actorIndex = { deleteMany: jest.fn(async () => {}) };
    jest
      .spyOn(ActorIndex, 'getInstance')
      .mockReturnValue(actorIndex as unknown as ActorIndex);
    await teamOwnsSchedule();

    expect(teamEntitiesOnSchedule()).toEqual([]);
    expect(actorIndex.deleteMany).toHaveBeenCalledWith(
      { $or: [{ subject: TEAM, entity: `${SCHEDULE}#owner` }] },
      { transaction: undefined },
    );
    // Looks for another owner. Postgres can read the whole table for a plain LIMIT 1.
    const [{ query, options }] = relationships.reads.filter(read => read.query.resource);
    expect(query).toEqual({
      resource: { $gte: SCHEDULE, $lte: SCHEDULE },
      relation: 'owner',
    });
    // with `_id` it would read every owner there is
    expect(options).toMatchObject({ limit: 1 });
    expect(options?.sort).toEqual({ resource: 1 });
  });
});
