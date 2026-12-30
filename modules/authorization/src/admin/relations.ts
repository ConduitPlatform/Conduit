import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  ParsedRouterRequest,
  Query,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitNumber,
  ConduitString,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { RelationsController } from '../controllers/index.js';
import { isNil } from 'lodash-es';
import { Relationship } from '../models/index.js';
import escapeStringRegexp from 'escape-string-regexp';

export class RelationHandler {
  constructor(private readonly grpcSdk: ConduitGrpcSdk) {}

  registerRoutes(routingManager: RoutingManager) {
    routingManager.route(
      {
        path: '/relations',
        action: ConduitRouteActions.POST,
        description: `Creates a new relation.`,
        errors: [
          errors.INVALID_RESOURCE_IDENTIFIER,
          errors.INVALID_RELATION_NAME,
          errors.SUBJECT_AND_OBJECT_IDENTICAL,
          errors.RESOURCE_DEFINITION_NOT_FOUND,
          errors.RELATION_NOT_ALLOWED,
          errors.REDIS_TIMEOUT,
        ],
        bodyParams: {
          subject: ConduitString.Required,
          relation: ConduitString.Required,
          resource: ConduitString.Required,
        },
      },
      new ConduitRouteReturnDefinition('CreateRelation', Relationship.name),
      this.createRelation.bind(this),
    );
    routingManager.route(
      {
        path: '/relations/many',
        action: ConduitRouteActions.POST,
        description: `Creates many relations in one request. Body: subject, relation, resources[] (required). Enqueues async index jobs per tuple. Prefer post_authorization_relations for a single tuple. Validate subject/relation against the ResourceDefinition; batch ≤100 resources when possible. Admin-only.`,
        errors: [
          errors.INVALID_RESOURCE_IDENTIFIER,
          errors.INVALID_RELATION_NAME,
          errors.SUBJECT_AND_OBJECT_IDENTICAL,
          errors.RESOURCE_DEFINITION_NOT_FOUND,
          errors.RELATION_NOT_ALLOWED,
          errors.RELATIONS_ALREADY_EXIST,
          errors.RELATIONS_REQUIRED,
          errors.REDIS_TIMEOUT,
        ],
        bodyParams: {
          subject: ConduitString.Required,
          relation: ConduitString.Required,
          resources: [ConduitString.Required],
        },
      },
      new ConduitRouteReturnDefinition('CreateRelations', Relationship.name),
      this.createRelations.bind(this),
    );
    routingManager.route(
      {
        path: '/relations/:id',
        action: ConduitRouteActions.GET,
        description: `Returns a relation.`,
        errors: [errors.RELATION_NOT_FOUND],
        urlParams: {
          id: ConduitString.Required,
        },
      },
      new ConduitRouteReturnDefinition('Relation', Relationship.name),
      this.getRelation.bind(this),
    );
    routingManager.route(
      {
        path: '/relations',
        action: ConduitRouteActions.GET,
        description: `Returns queried relations.`,
        queryParams: {
          search: ConduitString.Optional,
          subjectType: ConduitString.Optional,
          resourceType: ConduitString.Optional,
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
        },
      },
      new ConduitRouteReturnDefinition('GetRelations', {
        relations: [Relationship.name],
        count: ConduitNumber.Required,
      }),
      this.getRelations.bind(this),
    );
    routingManager.route(
      {
        path: '/relations/:id',
        action: ConduitRouteActions.DELETE,
        description: `Deletes a relation.`,
        errors: [errors.RELATION_NOT_FOUND],
        urlParams: {
          id: ConduitString.Required,
        },
      },
      new ConduitRouteReturnDefinition('DeleteRelation', 'String'),
      this.deleteRelation.bind(this),
    );
  }

  async createRelation(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { subject, relation, resource } = call.request.bodyParams;
    return RelationsController.getInstance().createRelation(subject, relation, resource);
  }

  async createRelations(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { subject, relation, resources } = call.request.bodyParams;
    return RelationsController.getInstance().createRelations(
      subject,
      relation,
      resources,
    );
  }

  async getRelation(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id } = call.request.params;
    const found = await Relationship.getInstance().findOne({ _id: id });
    if (isNil(found)) {
      throw new ModuleError(errors.RELATION_NOT_FOUND);
    }
    return found;
  }

  async getRelations(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { subjectType, search, resourceType, sort } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;
    const query: Query<Relationship> = {
      ...(search
        ? {
            computedTuple: {
              $regex: `.*${escapeStringRegexp(search)}.*`,
              $options: 'i',
            },
          }
        : {}),
      ...(resourceType ? { resourceType } : {}),
      ...(subjectType ? { subjectType } : {}),
    };

    const relations = await Relationship.getInstance().findMany(query, {
      skip,
      limit,
      sort,
    });
    if (isNil(relations)) {
      throw new ModuleError(errors.RELATION_NOT_FOUND);
    }
    const count = await Relationship.getInstance().countDocuments(query);
    return { relations, count };
  }

  async deleteRelation(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id } = call.request.params;
    const found = await Relationship.getInstance().findOne({ _id: id });
    if (isNil(found)) {
      throw new ModuleError(errors.RELATION_NOT_FOUND);
    }
    await RelationsController.getInstance().deleteRelationById(id);
    return 'Relation deleted successfully';
  }
}
