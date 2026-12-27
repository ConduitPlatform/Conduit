import { TYPE } from '@conduitplatform/grpc-sdk';
import { ConduitBoolean, ConduitString } from '@conduitplatform/module-tools';

export const ConduitOptions = {
  cms: {
    crudOperations: {
      create: {
        enabled: ConduitBoolean.Optional,
        authenticated: ConduitBoolean.Optional,
      },
      read: {
        enabled: ConduitBoolean.Optional,
        authenticated: ConduitBoolean.Optional,
        filterableFields: {
          type: [TYPE.String],
          nullable: true,
          description:
            'Fields that clients may filter the list route by. An empty list allows none, null turns filtering off.',
        },
      },
      update: {
        enabled: ConduitBoolean.Optional,
        authenticated: ConduitBoolean.Optional,
      },
      delete: {
        enabled: ConduitBoolean.Optional,
        authenticated: ConduitBoolean.Optional,
      },
    },
  },
  permissions: {
    extendable: ConduitBoolean.Optional,
    canCreate: ConduitBoolean.Optional,
    canModify: ConduitString.Optional,
    canDelete: ConduitBoolean.Optional,
  },
  authorization: {
    enabled: ConduitBoolean.Optional,
  },
  realtime: {
    enabled: ConduitBoolean.Optional,
  },
  readPreference: ConduitString.Optional,
};
