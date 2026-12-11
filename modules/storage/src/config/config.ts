export default {
  active: {
    format: 'Boolean',
    default: true,
  },
  provider: {
    format: 'String',
    default: 'local',
  },
  authorization: {
    enabled: {
      format: 'Boolean',
      default: false,
    },
  },
  defaultContainer: {
    format: 'String',
    default: 'conduit',
  },
  allowContainerCreation: {
    format: 'Boolean',
    default: true,
  },
  google: {
    serviceAccountKeyPath: {
      format: 'String',
      default: '',
    },
    serviceAccountKeyJson: {
      format: 'String',
      default: '',
    },
  },
  azure: {
    connectionString: { format: 'String', default: '' },
  },
  aws: {
    region: {
      format: 'String',
      default: '',
    },
    accessKeyId: {
      format: 'String',
      default: '',
    },
    secretAccessKey: {
      format: 'String',
      default: '',
    },
    accountId: {
      format: 'String',
      default: '',
    },
    endpoint: {
      format: 'String',
      default: '',
    },
    usePathStyle: {
      description:
        'Use path style addressing for S3 buckets (only for non-AWS S3 compatible providers)',
      format: 'Boolean',
      default: true,
    },
  },
  aliyun: {
    region: {
      format: 'String',
      default: '',
    },
    accessKeyId: {
      format: 'String',
      default: '',
    },
    accessKeySecret: {
      format: 'String',
      default: '',
    },
  },
  local: {
    storagePath: {
      format: 'String',
      default: '/var/tmp',
    },
    httpPort: {
      format: 'Number',
      default: 3100,
      doc: 'Port for the local storage HTTP file server (serves uploads/downloads)',
    },
    httpBaseUrl: {
      format: 'String',
      default: '',
      doc: 'External base URL for local storage file URLs. Leave empty to auto-derive from httpPort (http://localhost:{httpPort}). Override when the storage server is behind a reverse proxy or running in Docker.',
    },
    signingSecret: {
      format: 'String',
      default: '',
      doc: 'Hex-encoded HMAC secret (64 hex chars / 32 bytes) for signing file URLs. Leave empty to generate and persist a random secret on first configure (survives restarts).',
    },
  },
  enforceFileOwnership: {
    format: 'Boolean',
    default: true,
    doc: 'When authorization is disabled, restrict updates and deletes of private files that have an owner to that owner (see privateFileReadAccess for reads). Set to false to disable the ownership rules.',
  },
  legacyUnownedFileAccess: {
    format: 'String',
    enum: ['authenticated', 'deny'],
    default: 'authenticated',
    doc: 'Read access, when authorization is disabled, to private files created before ownership was recorded (no owner): any authenticated user (default) or no client access. These files are read-only for clients.',
  },
  privateFileReadAccess: {
    format: 'String',
    enum: ['owner', 'authenticated'],
    default: 'authenticated',
    doc: 'When authorization is disabled, who can read private files that belong to a user: any authenticated user (default, so that e.g. chat recipients can open attachments) or only the owner. Updates and deletes are always owner-only. Private files created without a user (admin and service uploads) are never readable by clients.',
  },
  maxFileSize: {
    format: 'Number',
    default: 52428800,
    doc: 'Maximum size of an uploaded file, in bytes (default 52428800, 50 MiB). Cloud upload URL generation requires a declared size while this is set, and S3-compatible providers enforce it on the signed upload.',
  },
  suffixOnNameConflict: {
    format: 'Boolean',
    doc: 'Defines if a suffix should be appended to the name of a file, upon creation, when name already exists',
    default: false,
  },
  /**
   * cdnConfiguration: {
   *   my_container: 'cdn.myhost.com'
   * }
   * Maps container names to their CDN host (single CDN per container)
   */
  cdnConfiguration: {
    format: 'Object',
    doc: 'Defines CDN host for each container (single CDN URL per container)',
    default: {},
  },
};
