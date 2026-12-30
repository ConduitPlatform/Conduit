import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  GrpcServer,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { ResourceHandler } from './resources.js';
import { RelationHandler } from './relations.js';
import {
  ActorIndex,
  ObjectIndex,
  Relationship,
  ResourceDefinition,
} from '../models/index.js';
import { QueueController } from '../controllers/index.js';
import { isNil } from 'lodash-es';
import { PermissionsAdminHandler } from './permissions.js';

export class AdminHandlers {
  private readonly resourceHandler: ResourceHandler;
  private readonly relationHandler: RelationHandler;
  private readonly permissionsHandler: PermissionsAdminHandler;
  private readonly routingManager: RoutingManager;

  constructor(
    private readonly server: GrpcServer,
    private readonly grpcSdk: ConduitGrpcSdk,
  ) {
    this.resourceHandler = new ResourceHandler(this.grpcSdk);
    this.relationHandler = new RelationHandler(this.grpcSdk);
    this.permissionsHandler = new PermissionsAdminHandler(this.grpcSdk);
    this.routingManager = new RoutingManager(this.grpcSdk.admin, this.server);
    this.registerAdminRoutes();
  }

  async reconstructIndices(
    call: ParsedRouterRequest,
    callback: (response: UnparsedRouterResponse) => void,
  ) {
    // used to trigger an index re-construction
    ConduitGrpcSdk.Logger.warn('Reconstructing indices...');
    if (isNil(call.request.bodyParams.soft) || call.request.bodyParams.soft === false) {
      ConduitGrpcSdk.Logger.warn('Wiping index data...');
      await Promise.all([
        ActorIndex.getInstance().deleteMany({}),
        // Not the public access: nothing else tells of resources that have no relations. The
        // row check removes what no definition gives.
        ObjectIndex.getInstance().deleteMany({ entity: { $ne: '*' } }),
      ]);
    }

    callback('ok');
    ConduitGrpcSdk.Logger.warn('Beginning index reconstruction...');
    await QueueController.getInstance().addRowCheck('now');
    const resources = await ResourceDefinition.getInstance().findMany({});
    ConduitGrpcSdk.Logger.info(`Found ${resources.length} resources...`);
    for (const resource of resources) {
      ConduitGrpcSdk.Logger.info(`Reconstructing index for ${resource.name}...`);
      const query = {
        subjectType: resource.name,
      };
      const relationsCount = await Relationship.getInstance().countDocuments(query);
      ConduitGrpcSdk.Logger.info(
        `Found ${relationsCount} relations for ${resource.name}...`,
      );
      let remaining = relationsCount;
      let lastId: string | undefined;
      for (;;) {
        const relations = await Relationship.getInstance().findMany(
          { ...query, ...(lastId ? { _id: { $gt: lastId } } : {}) },
          { sort: { _id: 1 }, limit: 1000, readPreference: 'primary' },
        );
        if (relations.length === 0) break;
        ConduitGrpcSdk.Logger.info(
          `Reconstructing index for ${resource.name}... ${remaining} remaining`,
        );
        await QueueController.getInstance().addRelationIndexJob(
          relations.map(r => {
            return { subject: r.subject, relation: r.relation, object: r.resource };
          }),
        );
        remaining -= relations.length;
        lastId = relations[relations.length - 1]._id;
      }
    }
  }

  private registerAdminRoutes() {
    this.routingManager.clear();
    this.routingManager.route(
      {
        path: '/indexer/reconstruct',
        action: ConduitRouteActions.POST,
        bodyParams: {
          soft: ConduitBoolean.Optional,
        },
        description: `Rebuilds relation indexes. Body: soft (optional boolean, default false). soft=true keeps the indexes, adds what is missing and removes what no stored relation or resource definition gives; soft=false deletes all ActorIndex and ObjectIndex documents first, except those of public access, which interrupts the other access until the jobs have run. Returns "ok" immediately; work runs in background. Use only after index corruption or bulk imports — try soft=true first; require explicit user confirmation before soft=false.`,
      },
      new ConduitRouteReturnDefinition('IndexReconstruct', 'String'),
      this.reconstructIndices.bind(this),
    );
    this.relationHandler.registerRoutes(this.routingManager);
    this.resourceHandler.registerRoutes(this.routingManager);
    this.permissionsHandler.registerRoutes(this.routingManager);
    this.routingManager.registerRoutes().then();
  }
}
