import convict from 'convict';

const AppConfigSchema = {
  doc: 'Database module configuration',
  readPreference: {
    doc: 'MongoDB read preference for query routing',
    format: 'String',
    default: 'primary',
    enum: ['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest'],
  },
  writeConcern: {
    doc: 'MongoDB write concern level',
    format: 'String',
    default: '1',
    enum: ['1', 'majority'],
  },
  readConcern: {
    doc: 'MongoDB read concern level',
    format: 'String',
    default: 'local',
    enum: ['local', 'available', 'majority', 'linearizable', 'snapshot'],
  },
  viewCleanup: {
    enabled: {
      doc: 'Enable automatic cleanup of stale authorization views',
      format: 'Boolean',
      default: false,
    },
    stalenessThresholdMs: {
      doc: 'Time in milliseconds after which an unused view is considered stale',
      format: 'Number',
      default: 7 * 24 * 60 * 60 * 1000,
    },
    cronPattern: {
      doc: 'Cron pattern for scheduling cleanup. Required when view cleanup is enabled. Example: "0 3 * * *" for daily at 3 AM',
      format: 'String',
      default: '',
    },
    accessUpdateIntervalMs: {
      doc: 'Minimum time in milliseconds between lastAccessedAt updates for the same view (throttle)',
      format: 'Number',
      default: 60 * 60 * 1000,
    },
    batchSize: {
      doc: 'Maximum number of stale views to process per cleanup run. Use 0 for no limit',
      format: 'Number',
      default: 0,
    },
  },
  realtime: {
    enabled: {
      doc: 'Enable live updates for opted-in schemas',
      format: 'Boolean',
      default: false,
    },
  },
  cms: {
    maxPageSize: {
      doc: 'Maximum number of documents returned per page by client-facing reads',
      format: 'Number',
      default: 100,
    },
  },
  reads: {
    maxResponseBytes: {
      doc: 'Largest result of one read in bytes, measured as JSON. Larger reads fail. At most 104857600, which is the most that gRPC sends, and at least 1048576. 0 turns the check off',
      format: 'Number',
      default: 100 * 1024 * 1024,
    },
  },
  transactions: {
    maxDurationMs: {
      doc: 'Maximum lifetime in milliseconds of a transaction opened by a module. A transaction still open after this is rolled back',
      format: 'Number',
      default: 60 * 1000,
    },
  },
};

const config = convict(AppConfigSchema);
const configProperties = config.getProperties();
export type Config = typeof configProperties;
export default AppConfigSchema;
