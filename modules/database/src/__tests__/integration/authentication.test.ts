// The authentication module on a real database. Runs on SQLite by default; XR_DB_TYPE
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

const isSql = dbType !== 'mongodb';
// SQLite neither limits the length of a string nor migrates columns
const itMigrates = isSql && dbType !== 'sqlite' ? it : it.skip;

describe(`authentication (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let models: Record<string, any>;
  let grpcSdk: any;

  beforeAll(async () => {
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    const { ConfigController } = await import('@conduitplatform/module-tools');
    const { default: convict } = await import('convict');
    const { default: configSchema } =
      await import('../../../../authentication/src/config/index.js');
    const config: Indexable = convict(configSchema as any).getProperties();
    config.accessTokens.jwtSecret = 'secret';
    config.local.verification.required = false;
    ConfigController.getInstance().config = config;

    grpcSdk = { database: await databaseClient(adapter), isAvailable: () => false };
    const authentication = await import('../../../../authentication/src/models/index.js');
    models = Object.fromEntries(
      Object.entries(authentication)
        .map(([name, model]) => [name, (model as any).getInstance(grpcSdk.database)])
        // Client only borrows the schema of the router
        .filter(([, model]) => Object.keys(model.fields).length > 0),
    );
    await startModule(adapter, 'authentication', Object.values(models));
  });

  afterAll(() => storage?.drop());

  const newUser = async (fields: Indexable = {}) =>
    models.User.create({ email: `${crypto.randomUUID()}@example.com`, ...fields });

  describe('sign-in', () => {
    const password = 'Passw0rd!x1';
    let handler: any;
    let hashedPassword: string;

    beforeAll(async () => {
      const { LocalHandlers } =
        await import('../../../../authentication/src/handlers/local.js');
      const { TokenProvider } =
        await import('../../../../authentication/src/handlers/tokenProvider.js');
      const { AuthUtils } = await import('../../../../authentication/src/utils/index.js');
      TokenProvider.getInstance(grpcSdk);
      handler = new LocalHandlers(grpcSdk);
      hashedPassword = await AuthUtils.hashPassword(password, 4);
    });

    const signIn = (email: string) =>
      handler.authenticate({
        request: {
          params: { email, password },
          context: { clientId: 'anonymous-client' },
        },
      });

    it('stores the issued tokens', async () => {
      const user = await newUser({ hashedPassword });
      const { accessToken, refreshToken } = await signIn(user.email);
      expect(refreshToken).toBeTruthy();

      const stored = await models.AccessToken.findOne({ token: accessToken });
      expect(String(stored.user)).toBe(String(user._id));
      const session = await models.RefreshToken.findOne({ user: user._id });
      expect(String(session._id)).toBe(String(stored.session));
    });
  });

  describe('values of variable length', () => {
    const text = (length: number) => 'x'.repeat(length);
    const url = (length: number) => 'https://example.com/'.padEnd(length, 'x');
    const id = () =>
      dbType === 'mongodb'
        ? crypto.randomUUID().replaceAll('-', '').slice(0, 24)
        : crypto.randomUUID();
    const soon = () => new Date(Date.now() + 60_000);

    // the longest values the module accepts, or a realistic size where it sets no limit
    const documents: [string, () => Indexable][] = [
      ['AccessToken', () => ({ user: id(), token: text(4000), expiresOn: soon() })],
      [
        'OAuthAuthorizationRequest',
        () => ({
          requestId: id(),
          issuer: url(40),
          clientId: 'client',
          redirectUri: url(2048),
          scope: ['openid'],
          state: text(2048),
          nonce: text(2048),
          browserBindingHash: text(64),
          expiresAt: soon(),
        }),
      ],
      [
        'OAuthAuthorizationCode',
        () => ({
          codeHash: id(),
          requestId: id(),
          clientId: 'client',
          user: id(),
          issuer: url(40),
          redirectUri: url(2048),
          scope: ['openid'],
          nonce: text(2048),
          authTime: 1,
          expiresAt: soon(),
        }),
      ],
      [
        'OAuthClient',
        () => ({
          clientId: id(),
          name: 'client',
          logo: url(2048),
          clientType: 'public',
          redirectUris: [url(40)],
          allowedScopes: ['openid'],
          tokenEndpointAuthMethod: 'none',
        }),
      ],
      [
        'OAuthConnection',
        () => ({
          slug: id(),
          displayName: 'connection',
          icon: url(2048),
          connectionType: 'oidc',
          issuerUrl: url(2048),
          clientId: text(512),
          clientSecret: text(4096),
          scopes: ['openid'],
        }),
      ],
      [
        'ExternalIdentity',
        () => ({
          connection: id(),
          issuer: url(2048),
          sub: 'subject',
          user: id(),
          linkedAt: new Date(),
        }),
      ],
      // RSA 4096, base64
      ['BiometricToken', () => ({ user: id(), publicKey: text(736) })],
      [
        'TwoFactorSecret',
        () => ({ user: id(), secret: text(32), uri: text(500), qr: text(60_000) }),
      ],
      // hashed
      [
        'TwoFactorBackUpCodes',
        () => ({
          user: id(),
          codes: Array.from({ length: 10 }, (_, i) => `${i}${text(59)}`),
        }),
      ],
    ];

    it.each(documents)('%s keeps them whole', async (name, build) => {
      const document = build();
      const { _id } = await models[name].create(document);
      const stored = await models[name].findOne(
        { _id },
        { select: Object.keys(document).join(' ') },
      );
      for (const [field, value] of Object.entries(document)) {
        if (typeof value === 'string') expect(stored[field]).toBe(value);
        if (field === 'codes') expect(stored[field]).toEqual(value);
      }
    });
  });

  describe('upgrade', () => {
    let earlier: ModuleDatabase;

    beforeAll(async () => {
      earlier = await createModuleDatabase();
    });
    afterAll(() => earlier?.drop());

    // the schemas as they were before any column was declared as TEXT
    const withoutSqlTypes = (all: ConduitSchema[]) =>
      all.map(({ name, fields, modelOptions, collectionName }) => ({
        name,
        fields: JSON.parse(JSON.stringify(fields), (key, value) =>
          key === 'sqlType' ? undefined : value,
        ),
        modelOptions,
        collectionName,
      })) as ConduitSchema[];

    const columnType = async (replica: any, model: string, field: string) => {
      const table = replica.models[model].model.getTableName();
      const columns = await replica.sequelize.getQueryInterface().describeTable(table);
      return columns[field].type;
    };

    itMigrates('widens the columns of an existing database once', async () => {
      const all = Object.values(models) as ConduitSchema[];
      const old: any = await earlier.connect();
      await startModule(old, 'authentication', withoutSqlTypes(all));
      expect(await columnType(old, 'AccessToken', 'token')).toMatch(/\(255\)/);
      const { _id } = await old.models.AccessToken.create({
        user: crypto.randomUUID(),
        token: 'existing',
        expiresOn: new Date(),
      });

      // the first start of the new version, on two replicas at the same time
      const replicas: any[] = [await earlier.connect(), await earlier.connect()];
      await Promise.all(
        replicas.map(replica => startModule(replica, 'authentication', all)),
      );
      expect(await columnType(old, 'AccessToken', 'token')).toBe('TEXT');
      expect(await columnType(old, 'TwoFactorSecret', 'qr')).toBe('TEXT');
      expect(await columnType(old, 'RefreshToken', 'tokenHash')).toMatch(/\(255\)/);
      const kept = await replicas[0].models.AccessToken.findOne({ _id });
      expect(kept.token).toBe('existing');
      const token = 'x'.repeat(4000);
      await replicas[1].models.AccessToken.create({
        user: crypto.randomUUID(),
        token,
        expiresOn: new Date(),
      });
      // a replica that still runs the earlier version reads it too
      expect((await old.models.AccessToken.findOne({ token })).token).toBe(token);

      const restarted: any = await earlier.connect();
      const statements: string[] = [];
      const query = restarted.sequelize.query.bind(restarted.sequelize);
      restarted.sequelize.query = (sql: any, ...args: any[]) => {
        statements.push(typeof sql === 'string' ? sql : sql.query);
        return query(sql, ...args);
      };
      await startModule(restarted, 'authentication', all);
      expect(statements.length).toBeGreaterThan(0);
      expect(statements.filter(sql => /^\s*ALTER/i.test(sql))).toEqual([]);
    });
  });
});
