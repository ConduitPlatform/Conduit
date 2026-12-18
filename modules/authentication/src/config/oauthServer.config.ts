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
    // Changes apply as the existing rate-limit windows expire, not instantly.
    rateLimits: {
      authorize: {
        maxRequests: {
          doc: 'Per-IP request limit of the OIDC authorize routes (1 to 100000), counted separately for GET and POST. Changes apply as existing windows expire.',
          format: 'Number',
          default: 120,
        },
        resetInterval: {
          doc: 'Window in seconds of the OIDC authorize limit (1 to 86400).',
          format: 'Number',
          default: 900,
        },
      },
      resume: {
        maxRequests: {
          doc: 'Per-IP request limit of the OIDC resume routes (1 to 100000).',
          format: 'Number',
          default: 120,
        },
        resetInterval: {
          doc: 'Window in seconds of the OIDC resume limit (1 to 86400).',
          format: 'Number',
          default: 900,
        },
      },
      token: {
        maxRequests: {
          doc: 'Per-IP request limit of the OIDC token routes (1 to 100000).',
          format: 'Number',
          default: 200,
        },
        resetInterval: {
          doc: 'Window in seconds of the OIDC token limit (1 to 86400).',
          format: 'Number',
          default: 900,
        },
      },
      userinfo: {
        maxRequests: {
          doc: 'Per-IP request limit of the OIDC userinfo routes (1 to 100000).',
          format: 'Number',
          default: 600,
        },
        resetInterval: {
          doc: 'Window in seconds of the OIDC userinfo limit (1 to 86400).',
          format: 'Number',
          default: 900,
        },
      },
      revoke: {
        maxRequests: {
          doc: 'Per-IP request limit of the OIDC revoke routes (1 to 100000).',
          format: 'Number',
          default: 100,
        },
        resetInterval: {
          doc: 'Window in seconds of the OIDC revoke limit (1 to 86400).',
          format: 'Number',
          default: 900,
        },
      },
      request: {
        maxRequests: {
          doc: 'Per-IP request limit of the login-app request (GET /oauth/requests/:id and POST /oauth/requests/:id/complete) routes (1 to 100000).',
          format: 'Number',
          default: 60,
        },
        resetInterval: {
          doc: 'Window in seconds of the login-app request (GET /oauth/requests/:id and POST /oauth/requests/:id/complete) limit (1 to 86400).',
          format: 'Number',
          default: 900,
        },
      },
      connectionInit: {
        maxRequests: {
          doc: 'Per-IP request limit of the Conduit OAuth connection init (/init/conduit/:slug) routes (1 to 100000).',
          format: 'Number',
          default: 35,
        },
        resetInterval: {
          doc: 'Window in seconds of the Conduit OAuth connection init (/init/conduit/:slug) limit (1 to 86400).',
          format: 'Number',
          default: 900,
        },
      },
      connectionCallback: {
        maxRequests: {
          doc: 'Per-IP request limit of the Conduit OAuth connection callback (/hook/conduit/:slug) routes (1 to 100000).',
          format: 'Number',
          default: 50,
        },
        resetInterval: {
          doc: 'Window in seconds of the Conduit OAuth connection callback (/hook/conduit/:slug) limit (1 to 86400).',
          format: 'Number',
          default: 3600,
        },
      },
    },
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
