import { oauth2Schema } from '../constants/index.js';

export default {
  microsoft: {
    ...oauth2Schema,
    tenantId: {
      doc: 'The tenant id for the Microsoft app. Used ONLY when app is not multi-tenant.',
      format: 'String',
      default: '',
    },
    trustEmail: {
      doc: 'Use the Microsoft profile mail to match existing accounts when the app is multi-tenant (empty, common, organizations or consumers tenant). Mail is always used when a specific tenantId is set. Without either, accounts are matched by the Microsoft id only.',
      format: 'Boolean',
      default: false,
    },
  },
};
