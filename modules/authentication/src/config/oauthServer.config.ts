import {
  OAUTH_RATE_LIMIT_DEFAULTS,
  RATE_LIMIT_MAX_REQUESTS_MAX,
  RATE_LIMIT_RESET_INTERVAL_MAX,
  type OAuthRateLimitKey,
} from '../utils/oauthRateLimits.logic.js';

const RATE_LIMIT_LABELS: Record<OAuthRateLimitKey, string> = {
  authorize: 'OIDC authorize',
  resume: 'OIDC resume',
  token: 'OIDC token',
  userinfo: 'OIDC userinfo',
  revoke: 'OIDC revoke',
  request:
    'login-app request (GET /oauth/requests/:id and POST /oauth/requests/:id/complete)',
  connectionInit: 'Conduit OAuth connection init (/init/conduit/:slug)',
  connectionCallback: 'Conduit OAuth connection callback (/hook/conduit/:slug)',
};

// Changes apply as the existing rate-limit windows expire, not instantly.
const rateLimits = Object.fromEntries(
  (Object.keys(OAUTH_RATE_LIMIT_DEFAULTS) as OAuthRateLimitKey[]).map(key => {
    const label = RATE_LIMIT_LABELS[key];
    const defaults = OAUTH_RATE_LIMIT_DEFAULTS[key];
    const perMethod = key === 'authorize' ? ', counted separately for GET and POST' : '';
    return [
      key,
      {
        maxRequests: {
          doc: `Per-IP request limit of the ${label} routes (1 to ${RATE_LIMIT_MAX_REQUESTS_MAX})${perMethod}. Changes apply as existing windows expire.`,
          format: 'Number',
          default: defaults.maxRequests,
        },
        resetInterval: {
          doc: `Window in seconds of the ${label} limit (1 to ${RATE_LIMIT_RESET_INTERVAL_MAX}).`,
          format: 'Number',
          default: defaults.resetInterval,
        },
      },
    ];
  }),
);

export default {
  oauthServer: {
    enabled: {
      doc: 'Turns the global OpenID Connect provider on (issuer <hostUrl>/hook/authentication/oidc).',
      format: 'Boolean',
      default: false,
    },
    issuer: {
      doc: 'Read-only. Set to <hostUrl>/hook/authentication/oidc on first enable and never changed.',
      format: 'String',
      default: '',
    },
    loginUrl: {
      doc: 'The login page users are sent to. https, or http for localhost. Required to enable.',
      format: 'String',
      default: '',
    },
    consentMode: {
      doc: "Consent screen policy: 'always', 'once' (first grant per client) or 'skipFirstParty'.",
      format: 'String',
      enum: ['always', 'once', 'skipFirstParty'],
      default: 'once',
    },
    allowedScopes: {
      doc: 'Scopes clients may request: a subset of openid, profile, email, offline_access.',
      format: 'Array',
      default: ['openid', 'profile', 'email', 'offline_access'],
    },
    accessTokenLifetime: {
      doc: 'Access and id token lifetime in seconds (60 to 3600).',
      format: 'Number',
      default: 600,
    },
    refreshTokenLifetime: {
      doc: 'Absolute refresh grant lifetime in seconds.',
      format: 'Number',
      default: 2592000,
    },
    offlineAccess: {
      doc: 'Allows refresh tokens (the offline_access scope).',
      format: 'Boolean',
      default: true,
    },
    rateLimits,
    signing: {
      kid: {
        doc: 'Id of the current OIDC signing key. Generated when the OAuth server is enabled.',
        format: 'String',
        default: '',
      },
      publicKey: {
        doc: 'PEM-encoded RSA public key (SPKI) of the current OIDC signing key.',
        format: 'String',
        default: '',
      },
      privateKey: {
        doc: 'PEM-encoded RSA private key (PKCS8) of the current OIDC signing key.',
        format: 'String',
        default: '',
        sensitive: true,
      },
      previousKid: {
        doc: 'Id of the previous OIDC signing key, kept until previousRetiredAt after a rotation.',
        format: 'String',
        default: '',
      },
      previousPublicKey: {
        doc: 'PEM-encoded public key of the previous OIDC signing key.',
        format: 'String',
        default: '',
      },
      previousRetiredAt: {
        doc: 'Absolute ms epoch after which the previous OIDC key is no longer published. 0 = none.',
        format: 'Number',
        default: 0,
      },
    },
  },
};
