import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  ParsedRouterRequest,
  TYPE,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitJson,
  ConduitNumber,
  ConduitString,
  GrpcServer,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { BACKFILL_GATE_ERRORS, SEARCH_ERRORS } from '../routeErrors.js';
import { EmbeddingsApi } from '../api/embeddingsApi.js';
import {
  registerRoutesWithBackoff,
  type AdminRouteRegistrationOptions,
} from '../utils/adminRouteRegistration.js';
import {
  BACKFILL_BODY,
  CONFIG_BODY,
  EMBEDDINGS_ADMIN_ROUTES,
  SEARCH_BODY,
} from './routes.js';

const ADMIN_CALLER = { platformAdmin: true as const };

export class AdminHandlers {
  private readonly routingManager: RoutingManager;

  constructor(
    private readonly server: GrpcServer,
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly api: EmbeddingsApi,
  ) {
    this.routingManager = new RoutingManager(this.grpcSdk.admin, this.server);
  }

  /**
   * Declares admin routes and publishes them to core at `serviceUrl`.
   * Failures are logged and retried. This never rejects.
   */
  async registerAdminRoutes(
    serviceUrl: string,
    options?: AdminRouteRegistrationOptions,
  ): Promise<void> {
    try {
      this.declareAdminRoutes();
      await registerRoutesWithBackoff({
        serviceUrl,
        register: url => this.routingManager.registerRoutes(url),
        logError: (message, error) => {
          ConduitGrpcSdk.Logger.error(message);
          ConduitGrpcSdk.Logger.error(error as Error);
        },
        ...options,
      });
    } catch (error) {
      ConduitGrpcSdk.Logger.error('Failed to register admin routes for embeddings');
      ConduitGrpcSdk.Logger.error(error as Error);
    }
  }

  async listConfigs(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    return this.api.getConfigs(
      {
        schemaName: call.request.params.schemaName,
        id: call.request.params.id,
      },
      ADMIN_CALLER,
    );
  }

  async getConfig(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const result = await this.api.getConfigs(
      { id: call.request.params.id },
      ADMIN_CALLER,
    );
    return result.configs[0];
  }

  async upsertConfig(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const params = call.request.params as {
      schemaName: string;
      sourceFields: string[];
      targetField: string;
      provider?: string;
      model?: string;
      dimensions?: number;
      similarity?: string;
      sourceFieldAllowlist?: string[];
      enabled?: boolean;
    };
    return this.api.upsertConfig(params, ADMIN_CALLER);
  }

  async deleteConfig(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    return this.api.deleteConfig({ id: call.request.params.id }, ADMIN_CALLER);
  }

  async getCapabilities(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    return this.api.getCapabilities(call.request.params.schemaName);
  }

  async getStatus(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    return this.api.getStatus(call.request.params.schemaName);
  }

  async listBackfills(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    return this.api.listBackfills(
      {
        schemaName: call.request.params.schemaName,
        state: call.request.params.state,
        configId: call.request.params.configId,
        skip: call.request.params.skip,
        limit: call.request.params.limit,
      },
      ADMIN_CALLER,
    );
  }

  async startBackfill(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const filter = call.request.params.filter;
    return this.api.startBackfill(
      {
        schemaName: call.request.params.schemaName,
        batchSize: call.request.params.batchSize,
        configId: call.request.params.configId,
        onlyMissing: call.request.params.onlyMissing,
        filter:
          filter == null
            ? undefined
            : typeof filter === 'string'
              ? filter
              : JSON.stringify(filter),
      },
      ADMIN_CALLER,
    );
  }

  async getBackfill(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    return this.api.getBackfill(call.request.params.id, ADMIN_CALLER);
  }

  async cancelBackfill(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    return this.api.cancelBackfill(call.request.params.id, ADMIN_CALLER);
  }

  async resumeBackfill(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    return this.api.resumeBackfill(call.request.params.id, ADMIN_CALLER);
  }

  async semanticSearch(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const filter = call.request.params.filter;
    const result = await this.api.semanticSearch(
      {
        schemaName: call.request.params.schemaName,
        text: call.request.params.text,
        targetField: call.request.params.targetField,
        limit: call.request.params.limit,
        filter:
          filter == null
            ? undefined
            : typeof filter === 'string'
              ? filter
              : JSON.stringify(filter),
        adminOperator: true,
      },
      ADMIN_CALLER,
    );
    return {
      hits: result.hits.map(hit => ({
        ...hit,
        document: JSON.parse(hit.document),
      })),
    };
  }

  private declareAdminRoutes() {
    this.routingManager.clear();
    const descriptions = new Map(
      EMBEDDINGS_ADMIN_ROUTES.map(route => [
        `${route.action}:${route.path}`,
        route.description,
      ]),
    );
    this.routingManager.route(
      {
        path: '/configs',
        action: ConduitRouteActions.GET,
        description: descriptions.get(`${ConduitRouteActions.GET}:/configs`),
        queryParams: {
          schemaName: ConduitString.Optional,
          id: ConduitString.Optional,
        },
        errors: [
          errors.EMBEDDING_CONFIG_NOT_FOUND,
          errors.EMBEDDING_SCHEMA_DENIED,
          errors.EMBEDDINGS_OPERATION_FAILED,
        ],
      },
      new ConduitRouteReturnDefinition('GetEmbeddingConfigs', {
        configs: [ConduitJson.Required],
      }),
      this.listConfigs.bind(this),
    );
    this.routingManager.route(
      {
        path: '/configs',
        action: ConduitRouteActions.POST,
        description: descriptions.get(`${ConduitRouteActions.POST}:/configs`),
        bodyParams: CONFIG_BODY as never,
        errors: [
          errors.EMBEDDING_SCHEMA_DENIED,
          errors.EMBEDDING_SCHEMA_NOT_ELIGIBLE,
          errors.EMBEDDING_CONFIG_INVALID,
          errors.EMBEDDING_PROVIDER_INVALID,
          errors.SOURCE_FIELD_INVALID,
          errors.EMBEDDING_FIELD_COLLISION,
          errors.EMBEDDING_DIMENSION_CHANGE_NOT_ALLOWED,
          errors.EMBEDDINGS_MODULE_DISABLED,
          errors.VECTOR_SEARCH_UNSUPPORTED,
          errors.VECTOR_UNAVAILABLE,
          errors.ENABLED_EMBEDDING_CONFIG_NOT_FOUND,
          errors.EMBEDDING_CONFIG_UNUSABLE,
          errors.EMBEDDINGS_OPERATION_FAILED,
        ],
      },
      new ConduitRouteReturnDefinition('UpsertEmbeddingConfig', {
        config: ConduitJson.Required,
        warnings: [ConduitString.Required],
      }),
      this.upsertConfig.bind(this),
    );
    this.routingManager.route(
      {
        path: '/configs/:id',
        action: ConduitRouteActions.GET,
        description: descriptions.get(`${ConduitRouteActions.GET}:/configs/:id`),
        urlParams: { id: ConduitString.Required },
        errors: [
          errors.EMBEDDING_CONFIG_NOT_FOUND,
          errors.EMBEDDING_SCHEMA_DENIED,
          errors.EMBEDDINGS_OPERATION_FAILED,
        ],
      },
      new ConduitRouteReturnDefinition('GetEmbeddingConfig', TYPE.JSON),
      this.getConfig.bind(this),
    );
    this.routingManager.route(
      {
        path: '/configs/:id',
        action: ConduitRouteActions.DELETE,
        description: descriptions.get(`${ConduitRouteActions.DELETE}:/configs/:id`),
        urlParams: { id: ConduitString.Required },
        errors: [
          errors.EMBEDDING_CONFIG_NOT_FOUND,
          errors.EMBEDDING_SCHEMA_DENIED,
          errors.EMBEDDINGS_OPERATION_FAILED,
        ],
      },
      new ConduitRouteReturnDefinition('DeleteEmbeddingConfig', {
        config: ConduitJson.Required,
      }),
      this.deleteConfig.bind(this),
    );
    this.routingManager.route(
      {
        path: '/capabilities',
        action: ConduitRouteActions.GET,
        description: descriptions.get(`${ConduitRouteActions.GET}:/capabilities`),
        queryParams: { schemaName: ConduitString.Optional },
        errors: [errors.EMBEDDINGS_OPERATION_FAILED],
      },
      new ConduitRouteReturnDefinition('GetEmbeddingCapabilities', {
        capabilities: ConduitJson.Required,
        warnings: [ConduitString.Required],
      }),
      this.getCapabilities.bind(this),
    );
    this.routingManager.route(
      {
        path: '/status',
        action: ConduitRouteActions.GET,
        description: descriptions.get(`${ConduitRouteActions.GET}:/status`),
        queryParams: { schemaName: ConduitString.Optional },
        errors: [errors.EMBEDDINGS_OPERATION_FAILED],
      },
      new ConduitRouteReturnDefinition('GetEmbeddingStatus', {
        enabled: ConduitBoolean.Required,
        ready: ConduitBoolean.Required,
        capabilities: ConduitJson.Required,
        generationQueue: ConduitJson.Required,
        backfillQueue: ConduitJson.Required,
        warnings: [ConduitString.Required],
      }),
      this.getStatus.bind(this),
    );
    this.routingManager.route(
      {
        path: '/backfills',
        action: ConduitRouteActions.GET,
        description: descriptions.get(`${ConduitRouteActions.GET}:/backfills`),
        queryParams: {
          schemaName: ConduitString.Optional,
          state: ConduitString.Optional,
          configId: ConduitString.Optional,
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
        },
        errors: [errors.EMBEDDING_SCHEMA_DENIED, errors.EMBEDDINGS_OPERATION_FAILED],
      },
      new ConduitRouteReturnDefinition('ListEmbeddingBackfills', {
        runs: [ConduitJson.Required],
        count: ConduitNumber.Required,
      }),
      this.listBackfills.bind(this),
    );
    this.routingManager.route(
      {
        path: '/backfills',
        action: ConduitRouteActions.POST,
        description: descriptions.get(`${ConduitRouteActions.POST}:/backfills`),
        bodyParams: BACKFILL_BODY,
        errors: [
          errors.EMBEDDING_SCHEMA_DENIED,
          errors.FILTER_INVALID,
          errors.BACKFILL_REQUEST_INVALID,
          ...BACKFILL_GATE_ERRORS,
          errors.EMBEDDINGS_OPERATION_FAILED,
        ],
      },
      new ConduitRouteReturnDefinition('StartEmbeddingBackfill', {
        queued: ConduitNumber.Required,
        runs: [ConduitJson.Required],
        warnings: [ConduitString.Required],
      }),
      this.startBackfill.bind(this),
    );
    this.routingManager.route(
      {
        path: '/backfills/:id',
        action: ConduitRouteActions.GET,
        description: descriptions.get(`${ConduitRouteActions.GET}:/backfills/:id`),
        urlParams: { id: ConduitString.Required },
        errors: [
          errors.BACKFILL_REQUEST_INVALID,
          errors.BACKFILL_NOT_FOUND,
          errors.EMBEDDING_SCHEMA_DENIED,
          errors.EMBEDDINGS_OPERATION_FAILED,
        ],
      },
      new ConduitRouteReturnDefinition('GetEmbeddingBackfill', TYPE.JSON),
      this.getBackfill.bind(this),
    );
    this.routingManager.route(
      {
        path: '/backfills/:id/cancel',
        action: ConduitRouteActions.POST,
        description: descriptions.get(
          `${ConduitRouteActions.POST}:/backfills/:id/cancel`,
        ),
        urlParams: { id: ConduitString.Required },
        errors: [
          errors.BACKFILL_REQUEST_INVALID,
          errors.BACKFILL_NOT_FOUND,
          errors.EMBEDDING_SCHEMA_DENIED,
          errors.BACKFILL_STATE_CONFLICT,
          errors.EMBEDDINGS_OPERATION_FAILED,
        ],
      },
      new ConduitRouteReturnDefinition('CancelEmbeddingBackfill', {
        run: ConduitJson.Required,
      }),
      this.cancelBackfill.bind(this),
    );
    this.routingManager.route(
      {
        path: '/backfills/:id/resume',
        action: ConduitRouteActions.POST,
        description: descriptions.get(
          `${ConduitRouteActions.POST}:/backfills/:id/resume`,
        ),
        urlParams: { id: ConduitString.Required },
        errors: [
          errors.BACKFILL_REQUEST_INVALID,
          errors.BACKFILL_NOT_FOUND,
          errors.EMBEDDING_SCHEMA_DENIED,
          ...BACKFILL_GATE_ERRORS,
          errors.BACKFILL_STATE_CONFLICT,
          errors.EMBEDDINGS_OPERATION_FAILED,
        ],
      },
      new ConduitRouteReturnDefinition('ResumeEmbeddingBackfill', {
        run: ConduitJson.Required,
      }),
      this.resumeBackfill.bind(this),
    );
    this.routingManager.route(
      {
        path: '/search',
        action: ConduitRouteActions.POST,
        description: descriptions.get(`${ConduitRouteActions.POST}:/search`),
        bodyParams: SEARCH_BODY,
        errors: [...SEARCH_ERRORS, errors.EMBEDDINGS_OPERATION_FAILED],
      },
      new ConduitRouteReturnDefinition('AdminSemanticSearch', {
        hits: [ConduitJson.Required],
      }),
      this.semanticSearch.bind(this),
    );
  }
}
