// The chat module on a real database. Runs on SQLite by default; XR_DB_TYPE
// (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import type { ConduitSchema, Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  databaseClient,
  dbType,
  type ModuleDatabase,
  startModule,
} from './support/moduleDatabase.js';

// a second connection to SQLite in memory opens another database
const itRestarts = dbType === 'sqlite' ? it.skip : it;

describe(`chat (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let models: Record<string, any>;
  let users: string[];
  let routes: any;
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);

  const call = (user: string, params: Indexable = {}) => ({
    request: { params, context: { user: { _id: user } } },
  });
  const createRoom = async (name: string, creator: string, others: string[]) =>
    (await routes.createRoom(call(creator, { roomName: name, users: others }))).roomId;
  const roomNames = async (user: string, params: Indexable = {}) => {
    const { rooms, count } = await routes.getRooms(
      call(user, { skip: 0, limit: 10, ...params }),
    );
    expect(count).toBe(rooms.length);
    return rooms.map((room: Indexable) => room.name).sort();
  };

  beforeAll(async () => {
    process.on('unhandledRejection', onRejection);
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    const { ConfigController } = await import('@conduitplatform/module-tools');
    const { default: convict } = await import('convict');
    const { default: configSchema } =
      await import('../../../../chat/src/config/index.js');
    const config: Indexable = convict(configSchema as any).getProperties();
    config.explicit_room_joins.enabled = false;
    ConfigController.getInstance().config = config;

    const database = await databaseClient(adapter);
    // Client only borrows the schema of the router
    const { Client: _, ...authentication } =
      await import('../../../../authentication/src/models/index.js');
    const { User } = authentication;
    const { File } = await import('../../../../storage/src/models/index.js');
    const chat = await import('../../../../chat/src/models/index.js');
    chat.User.getInstance(database);
    models = Object.fromEntries(
      Object.entries(chat)
        .filter(([name]) => name !== 'User')
        .map(([name, model]) => [name, (model as any).getInstance(database)]),
    );
    await Promise.all([
      startModule(adapter, 'chat', Object.values(models) as ConduitSchema[]),
      startModule(adapter, 'storage', [File.getInstance(database)]),
      startModule(
        adapter,
        'authentication',
        Object.values(authentication).map((m: any) => m.getInstance(database)),
      ),
    ]);
    const created = ['a', 'b', 'c'].map(name =>
      User.getInstance().create({ email: `${name}@example.com` } as any),
    );
    users = (await Promise.all(created)).map(user => String(user._id));

    const { ChatRoutes } = await import('../../../../chat/src/routes/index.js');
    routes = new ChatRoutes(
      {} as any,
      {
        database,
        config: { get: async () => config },
        isAvailable: () => false,
      } as any,
    );
  });

  afterAll(async () => {
    process.off('unhandledRejection', onRejection);
    await storage?.drop();
  });

  beforeEach(async () => {
    await models.ChatMessage.deleteMany({});
    await models.ChatRoom.deleteMany({});
  });

  it('creates rooms and lists them for their participants', async () => {
    const [a, b, c] = users;
    const id = await createRoom('ab', a, [b]);
    await createRoom('ac', a, [c]);
    expect(await roomNames(a)).toEqual(['ab', 'ac']);
    expect(await roomNames(b)).toEqual(['ab']);
    expect(await roomNames(c)).toEqual(['ac']);

    const room = await models.ChatRoom.findOne({ _id: id });
    expect(room.participants.map(String).sort()).toEqual([a, b].sort());
    expect(room.participantsLog).toHaveLength(2);
    expect(String(room.creator)).toBe(a);
    await expect(routes.getRoom(call(c, { id }))).rejects.toThrow();
  });

  it('pages through the rooms of a user', async () => {
    const [a, b, c] = users;
    for (const name of ['1', '2', '3']) await createRoom(name, a, [b, c]);
    const { rooms, count } = await routes.getRooms(call(a, { skip: 1, limit: 1 }));
    expect(rooms).toHaveLength(1);
    expect(rooms[0].participants).toHaveLength(3);
    expect(count).toBe(3);
  });

  it('returns the participants as users on request', async () => {
    const [a, b] = users;
    const id = await createRoom('ab', a, [b]);
    const room = await models.ChatRoom.findOne({ _id: id }, { populate: 'participants' });
    expect(room.participants.map((user: Indexable) => user.email).sort()).toEqual([
      'a@example.com',
      'b@example.com',
    ]);
    expect(room.participantsLog).toHaveLength(2);
  });

  it('adds users to a room and lets them leave', async () => {
    const [a, b, c] = users;
    const roomId = await createRoom('ab', a, [b]);
    await routes.addUsersToRoom(call(a, { roomId, users: [c] }));
    expect(await roomNames(c)).toEqual(['ab']);
    await routes.leaveRoom(call(b, { roomId }));
    expect(await roomNames(b)).toEqual([]);
    const room = await models.ChatRoom.findOne({ _id: roomId });
    expect(room.participants.map(String).sort()).toEqual([a, c].sort());
    expect(room.participantsLog).toHaveLength(4);
  });

  it('keeps who has read a message', async () => {
    const [a, b, c] = users;
    const room = await createRoom('ab', a, [b, c]);
    const send = (message: string) =>
      models.ChatMessage.create({ message, senderUser: a, room, readBy: [a] });
    expect((await send('one')).readBy.map(String)).toEqual([a]);
    await send('two');
    const unread = (user: string) => ({ room, readBy: { $ne: user } });
    expect(await models.ChatMessage.countDocuments(unread(a))).toBe(0);
    expect(await models.ChatMessage.countDocuments(unread(b))).toBe(2);
    for (let i = 0; i < 2; i++) {
      await models.ChatMessage.updateMany(unread(b), { $push: { readBy: b } });
    }
    expect(await models.ChatMessage.countDocuments(unread(b))).toBe(0);
    expect(await models.ChatMessage.countDocuments(unread(c))).toBe(2);
    const { messages, count } = await routes.getMessages(
      call(b, { roomId: room, skip: 0, limit: 10 }),
    );
    expect(count).toBe(2);
    const message = await routes.getMessage(call(b, { messageId: messages[0]._id }));
    expect(message.room.participants.map(String).sort()).toEqual([...users].sort());
    for (const message of messages) {
      expect(message.readBy.map(String).sort()).toEqual([a, b].sort());
    }
  });

  it('keeps a long message', async () => {
    const [a, b] = users;
    const room = await createRoom('ab', a, [b]);
    const message = 'long '.repeat(400);
    const sent = { message, senderUser: a, room, readBy: [a] };
    const { _id } = await models.ChatMessage.create(sent);
    expect((await models.ChatMessage.findOne({ _id })).message).toBe(message);
  });

  itRestarts('starts again with the stored schemas', async () => {
    const [a, b] = users;
    const id = await createRoom('ab', a, [b]);
    const restarted = await storage.connect();
    await restarted.recoverSchemasFromDatabase();
    await startModule(restarted, 'chat', Object.values(models) as ConduitSchema[]);
    const room = await restarted.models.ChatRoom.findOne({ _id: id, participants: a });
    expect(room.participants).toHaveLength(2);
    expect(rejections).toEqual([]);
  });

  it('deletes a schema along with its join tables', async () => {
    await adapter.deleteSchema('ChatMessage', true, 'chat');
    expect(adapter.models.ChatMessage).toBeUndefined();
    await startModule(adapter, 'chat', [models.ChatMessage]);
    expect(await models.ChatMessage.countDocuments({})).toBe(0);
  });
});
