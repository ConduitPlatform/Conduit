import {
  CompatibleIndexType,
  ConduitModel,
  DatabaseProvider,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';
import {
  REALM_OAUTH_PROVIDERS,
  RealmLinking,
  RealmOAuthSecrets,
  RealmPolicies,
  StoredRealmStrategies,
} from '../utils/realm.logic.js';
import type { OAuthServerSettings } from '../utils/oauthServer.logic.js';

const enabledFlag = (def = false) => ({ type: TYPE.Boolean, default: def }) as const;

function oauthProviderSchema(provider: string): ConduitModel {
  return {
    enabled: enabledFlag(),
    clientId: { type: TYPE.String, required: false },
    redirect_uri: { type: TYPE.String, required: false },
    accountLinking: { type: TYPE.Boolean, required: false },
    ...(provider === 'apple'
      ? {
          teamId: { type: TYPE.String, required: false },
          keyId: { type: TYPE.String, required: false },
        }
      : {}),
  };
}

const oauthSchema: ConduitModel = Object.fromEntries(
  REALM_OAUTH_PROVIDERS.map(provider => [provider, oauthProviderSchema(provider)]),
);

const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  // realm team id. Uniqueness is guaranteed by the unique index below.
  team: {
    type: TYPE.ObjectId,
    required: true,
    index: {
      type: CompatibleIndexType.Ascending,
      options: { unique: true },
    },
  },
  active: {
    type: TYPE.Boolean,
    default: true,
    required: true,
  },
  strategies: {
    local: {
      enabled: enabledFlag(true),
      verificationRequired: { type: TYPE.Boolean, required: false },
    },
    username: { enabled: enabledFlag() },
    magicLink: { enabled: enabledFlag() },
    phone: { enabled: enabledFlag() },
    metamask: { enabled: enabledFlag() },
    biometric: { enabled: enabledFlag() },
    oauth: oauthSchema,
    // [{ connection: <OAuthConnection id>, accountLinking?: boolean }]; JSON because SQL
    // flattens nested objects
    connections: { type: TYPE.JSON, default: [] },
  },
  registration: {
    allowWithoutInvite: enabledFlag(),
  },
  policies: {
    requireTwoFa: enabledFlag(),
    requireVerifiedEmail: enabledFlag(),
    // `default: []` because SQL stores primitive arrays joined by ';' (NULL crashes the
    // getter). Readers still go through normalizeIdList: `[]` reads back as `['']`.
    allowedClientIds: { type: [TYPE.String], default: [] },
    guests: {
      allowed: enabledFlag(true),
      allowedHomeRealms: { type: [TYPE.ObjectId], default: [] },
      directSignIn: enabledFlag(true),
    },
    // Session policy. `null` = inherit the global config; a realm can only tighten it.
    // Leaves are plain optional scalars without defaults (a `default` would be applied
    // as an override), and are always written explicitly (`null` included): nested
    // objects are flattened columns on SQL, so a deleted key would keep the old value.
    session: {
      refreshTokens: {
        expiryPeriod: { type: TYPE.Number, required: false },
        extendable: { type: TYPE.Boolean, required: false },
        maxLifetime: { type: TYPE.Number, required: false },
      },
    },
  },
  // account linking: inbound accounts from other realms may connect here (off by default),
  // outbound accounts of this realm may connect elsewhere (on by default)
  linking: {
    inbound: enabledFlag(),
    outbound: enabledFlag(true),
  },
  // OpenID Connect provider settings of the realm. `issuer` is server-set on first enable.
  oauthServer: {
    enabled: enabledFlag(),
    issuer: { type: TYPE.String, default: '' },
    loginUrl: { type: TYPE.String, default: '' },
    consentMode: { type: TYPE.String, default: 'once' },
    // `default: []` for the same SQL reason as allowedClientIds
    allowedScopes: {
      type: [TYPE.String],
      default: ['openid', 'profile', 'email', 'offline_access'],
    },
    accessTokenLifetime: { type: TYPE.Number, default: 600 },
    refreshTokenLifetime: { type: TYPE.Number, default: 2592000 },
    offlineAccess: enabledFlag(true),
    allowGuests: enabledFlag(),
  },
  // OAuth secrets, kept out of `strategies.oauth` because nested `select: false` is not
  // portable (SQL excludes by leaf name against flattened columns). Shape:
  //   { [provider]: { clientSecret?: string; privateKey?: string } }
  // Never returned by default reads; select it with `select: '+oauthSecrets'` (same
  // pattern as User.hashedPassword). Use maskRealmSettings/splitRealmSettingsInput.
  oauthSecrets: { type: TYPE.JSON, select: false },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
  conduit: {
    permissions: {
      extendable: false,
      canCreate: false,
      canModify: 'Nothing',
      canDelete: false,
    },
  },
} as const;
const collectionName = undefined;

export class RealmSettings extends ConduitActiveSchema<RealmSettings> {
  private static _instance: RealmSettings;
  _id: string;
  team: string;
  active: boolean;
  strategies: StoredRealmStrategies;
  registration: { allowWithoutInvite: boolean };
  policies: RealmPolicies;
  linking: RealmLinking;
  oauthServer: OAuthServerSettings;
  /** select: false; only present when read with `select: '+oauthSecrets'`. */
  oauthSecrets?: RealmOAuthSecrets | null;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, RealmSettings.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (RealmSettings._instance) return RealmSettings._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    RealmSettings._instance = new RealmSettings(database);
    return RealmSettings._instance;
  }
}
