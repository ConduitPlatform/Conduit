// Deleting a team of the authentication module with the controllers of the authorization
// module. Runs on SQLite by default; XR_DB_TYPE (mongodb | postgres | mariadb | mysql)
// and XR_DB_URI select another.
import { jest } from '@jest/globals';
import type { ConduitSchema, Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  databaseClient,
  dbType,
  type ModuleDatabase,
  startModule,
} from './support/moduleDatabase.js';

describe(`team deletion (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let grpcSdk: any;
  let relations: any;
  let permissions: any;
  let deleteTeam: (team: Indexable) => Promise<void>;
  let models: ConduitSchema[];

  beforeAll(async () => {
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    const { ConfigController } = await import('@conduitplatform/module-tools');
    const { hasConduitCode } = await import('@conduitplatform/grpc-sdk');
    ConfigController.getInstance().config = { teams: { enabled: true } } as any;

    const database = await databaseClient(adapter);
    const authorization = await import('../../../../authorization/src/models/index.js');
    const controllers =
      await import('../../../../authorization/src/controllers/index.js');
    const { createProcessPossibleConnectionsProcessor } =
      await import('../../../../authorization/src/jobs/processPossibleConnections.js');
    authorization.ObjectIndex.fitIndexes(adapter.getDatabaseType());
    models = [
      authorization.ActorIndex,
      authorization.ObjectIndex,
      authorization.Permission,
      authorization.Relationship,
      authorization.ResourceDefinition,
    ].map(model => model.getInstance(database));
    await startModule(adapter, 'authorization', models);

    grpcSdk = {
      database,
      isAvailable: () => true,
      // no decision is cached, so every check reads the index
      state: { getKey: async () => null, setKey: async () => {} },
    };
    // The queue runs its jobs in place.
    const process = createProcessPossibleConnectionsProcessor();
    (controllers.QueueController as any)._instance = {
      addFallbackJobs: async () => ({ run: async () => {}, cancel: async () => {} }),
      addPossibleConnectionJob: (
        object: string,
        subject: string,
        relation: string,
        relatedPermissions: Indexable,
        achievedPermissions: string[],
      ) =>
        process({
          data: { object, subject, relation, relatedPermissions, achievedPermissions },
        } as any),
    };
    controllers.IndexController.getInstance(grpcSdk);
    relations = controllers.RelationsController.getInstance(grpcSdk);
    permissions = controllers.PermissionsController.getInstance(grpcSdk);

    const { Team } = await import('../../../../authentication/src/models/index.js');
    await startModule(adapter, 'authentication', [Team.getInstance(database)]);
    const { deleteTeamAndDetachChildren } =
      await import('../../../../authentication/src/utils/teamRealm.js');
    deleteTeam = team => deleteTeamAndDetachChildren(grpcSdk, team as any);

    // The authorization client of the authentication module: the gRPC server sends the
    // sides that were left out as empty strings and accepts that there are no relations.
    grpcSdk.authorization = {
      createRelation: ({ subject, relation, resource }: Indexable) =>
        relations.createRelation(subject, relation, resource),
      deleteAllRelations: async ({ subject = '', resource = '' }: Indexable) => {
        await relations.deleteAllRelations({ subject, resource }).catch((e: Error) => {
          if (!hasConduitCode(e, 'RELATION_NOT_FOUND')) throw e;
        });
      },
      findRelation: ({
        subject,
        relation,
        resource,
        resourceType,
        subjectType,
        skip,
        limit,
      }: Indexable) =>
        relations
          .findRelations(
            { subject, relation, resource, resourceType, subjectType },
            skip,
            limit,
          )
          .then(([found, count]: [Indexable[], number]) => ({ relations: found, count })),
    };
  });

  afterAll(() => storage?.drop());

  beforeEach(async () => {
    for (const { name } of models) await adapter.models[name].deleteMany({});
    await adapter.models.Team.deleteMany({});
    const { User, Team } = await import('../../../../authentication/src/authz/index.js');
    for (const { name, relations, permissions } of [User, Team]) {
      await adapter.models.ResourceDefinition.create({
        name,
        relations: Object.fromEntries(relations.map(r => [r.name, r.resourceType])),
        permissions: Object.fromEntries(permissions.map(p => [p.name, p.roles])),
        version: 0,
      });
    }
  });

  const newTeam = async (name: string, parentTeam?: Indexable) => {
    const team = await adapter.models.Team.create({
      name,
      ...(parentTeam ? { parentTeam: parentTeam._id } : {}),
    });
    if (parentTeam) {
      await relations.createRelation(
        `Team:${parentTeam._id}`,
        'owner',
        `Team:${team._id}`,
      );
    }
    return team as Indexable;
  };
  const join = (user: string, relation: string, team: Indexable) =>
    relations.createRelation(`User:${user}`, relation, `Team:${team._id}`);
  const canRead = (user: string, team: Indexable) =>
    permissions.can(`User:${user}`, 'read', `Team:${team._id}`);
  const relationsOf = async (team: Indexable) =>
    (await adapter.models.Relationship.findMany({})).filter((relation: Indexable) =>
      [relation.subject, relation.resource].includes(`Team:${team._id}`),
    );

  it('removes the relations of the team and the access they gave', async () => {
    const parent = await newTeam('parent');
    const team = await newTeam('team', parent);
    const child = await newTeam('child', team);
    const other = await newTeam('other');
    await join('boss', 'owner', parent);
    await join('lead', 'owner', team);
    await join('lead', 'owner', other);
    await join('member', 'member', team);
    expect(await canRead('lead', team)).toBe(true);
    expect(await canRead('lead', child)).toBe(true);

    await deleteTeam(team);

    expect(await adapter.models.Team.findOne({ _id: team._id })).toBeNull();
    expect(await relationsOf(team)).toEqual([]);
    expect(await canRead('lead', team)).toBe(false);
    expect(await canRead('lead', child)).toBe(false);
    expect(await canRead('boss', team)).toBe(false);
    // the child moved to the parent, and the other team is as it was
    expect(await canRead('boss', child)).toBe(true);
    expect(await canRead('lead', other)).toBe(true);
  });

  it('deletes a team without relations', async () => {
    const team = await newTeam('team');
    await deleteTeam(team);
    expect(await adapter.models.Team.findOne({ _id: team._id })).toBeNull();
  });

  it('keeps the team when its relations cannot be removed, and deletes it on a retry', async () => {
    const team = await newTeam('team');
    // more than are removed at once
    for (let user = 0; user <= 100; user++) await join(`${user}`, 'owner', team);
    const actorIndex = adapter.models.ActorIndex as any;
    const remove = actorIndex.deleteMany.bind(actorIndex);
    const failing = jest
      .spyOn(actorIndex, 'deleteMany')
      // the first relations: with the relations, and once more after them
      .mockImplementationOnce(remove)
      .mockImplementationOnce(remove)
      .mockRejectedValueOnce(new Error('connection lost') as never);

    await expect(deleteTeam(team)).rejects.toThrow('connection lost');
    failing.mockRestore();
    expect(await adapter.models.Team.findOne({ _id: team._id })).not.toBeNull();

    await deleteTeam(team);
    expect(await adapter.models.Team.findOne({ _id: team._id })).toBeNull();
    expect(await relationsOf(team)).toEqual([]);
  });

  describe('deleteAllRelations', () => {
    let team: Indexable;
    let other: Indexable;

    beforeEach(async () => {
      team = await newTeam('team');
      other = await newTeam('other');
      for (const user of ['a', 'b']) {
        await join(user, 'owner', team);
        await join(user, 'owner', other);
      }
    });
    const access = async () => {
      const found: string[] = [];
      for (const user of ['a', 'b']) {
        if (await canRead(user, team)) found.push(`${user} team`);
        if (await canRead(user, other)) found.push(`${user} other`);
      }
      return found;
    };

    it.each([{}, { subject: '' }, { subject: undefined }])(
      'removes the relations on a resource (%j)',
      async absent => {
        await relations.deleteAllRelations({ ...absent, resource: `Team:${team._id}` });
        expect(await access()).toEqual(['a other', 'b other']);
      },
    );

    it.each([{}, { resource: '' }, { resource: undefined }])(
      'removes the relations of a subject (%j)',
      async absent => {
        await relations.deleteAllRelations({ ...absent, subject: 'User:a' });
        expect(await access()).toEqual(['b team', 'b other']);
      },
    );

    it('removes the relations between two sides', async () => {
      await relations.deleteAllRelations({
        subject: 'User:a',
        resource: `Team:${team._id}`,
      });
      expect(await access()).toEqual(['a other', 'b team', 'b other']);
    });

    it('leaves no access behind when it fails and is called again', async () => {
      const actorIndex = adapter.models.ActorIndex as any;
      const failing = jest
        .spyOn(actorIndex, 'deleteMany')
        .mockRejectedValueOnce(new Error('connection lost') as never);
      const sides = { subject: 'User:a', resource: `Team:${team._id}` };
      await expect(relations.deleteAllRelations(sides)).rejects.toThrow(
        'connection lost',
      );
      failing.mockRestore();

      await relations.deleteAllRelations(sides);
      expect(await access()).toEqual(['a other', 'b team', 'b other']);
    });

    it('removes the indexes of a resource with its last relation', async () => {
      const indexes = async () =>
        (await adapter.models.ObjectIndex.findMany({
          entity: `Team:${team._id}#owner`,
        })) as unknown[];
      await relations.deleteAllRelations({
        subject: 'User:a',
        resource: `Team:${team._id}`,
      });
      expect(await indexes()).not.toHaveLength(0);
      await relations.deleteAllRelations({ resource: `Team:${team._id}` });
      expect(await indexes()).toHaveLength(0);
    });

    it.each([{}, { subject: '', resource: '' }])(
      'needs a subject or a resource (%j)',
      async sides => {
        await expect(relations.deleteAllRelations(sides)).rejects.toThrow(
          'Subject or resource must be provided',
        );
        expect(await access()).toHaveLength(4);
      },
    );
  });
});
