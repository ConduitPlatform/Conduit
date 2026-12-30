import express, { NextFunction, Request, Response } from 'express';
import { GraphQlParser, isEmptyType, ParseResult } from './GraphQlParser.js';
import { findPopulation } from './utils/TypeUtils.js';
import { GraphQLJSON } from 'graphql-type-json';
import { getNamedType, GraphQLScalarType, isObjectType, Kind, parse } from 'graphql';
import { createHashKey, extractCachingGql } from '../cache.utils.js';
import { processParams } from './utils/SimpleTypeParamUtils.js';
import { importDbTypes } from '../utils/types.js';
import { ConduitRouter } from '../Router.js';
import { withoutUnknownTypes } from './utils/unknownTypes.js';
import { errorHandler } from './utils/Request.utils.js';
import {
  ConduitGrpcSdk,
  ConduitModel,
  ConduitReturn,
  ConduitRouteActions,
  ConduitRouteOptions,
  ConduitRouteParameters,
  Indexable,
  Params,
} from '@conduitplatform/grpc-sdk';
import { validateParams } from '../Rest/util.js';
import { extractClientIp } from '../utils/extractClientIp.js';
import { ConduitRoute, TypeRegistry } from '../classes/index.js';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@as-integrations/express5';
import { isArray, isEmpty } from 'lodash-es';

import { parseResolveInfo, ResolveTree } from 'graphql-parse-resolve-info';

import cookiePlugin from './utils/cookie.plugin.js';
import { extractResponseMeta, stripResponseMeta } from '../utils/responseMeta.js';
import { GraphQLResolveInfo } from 'graphql/index.js';

const APOLLO_REFRESH_DELAY_MS = 3000;

/** A date as handlers get it from REST. Others stay as they are, to be refused like there. */
function toIsoDate(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

export class GraphQLController extends ConduitRouter {
  typeDefs!: string;
  types!: string;
  queries!: string;
  mutations!: string;
  resolvers: any;
  private _apollo?: express.RequestHandler;
  private _apolloServer?: ApolloServer;
  /** The fields of the types that are relations, as `Type.field`. */
  private readonly _relationFields: Set<string> = new Set();
  private _apolloRefreshTimeout: NodeJS.Timeout | null = null;
  private readonly _parser: GraphQlParser;
  private _removed = '';

  constructor(
    grpcSdk: ConduitGrpcSdk,
    private readonly metrics?: {
      registeredRoutes?: {
        name: string;
      };
    },
  ) {
    super(grpcSdk);
    this._parser = new GraphQlParser();
    this.initialize();
    TypeRegistry.getInstance(grpcSdk, {
      name: 'graphql',
      updateHandler: this.updateSchemaType.bind(this),
    });
  }

  refreshGQLServer() {
    if (!this.typeDefs || this.typeDefs === ' ' || !this.resolvers) return;
    const registry = TypeRegistry.getInstance();
    if ([...this._parser.missingTypes].some(type => registry.getType(type))) {
      this.addConduitRoutes();
    }
    const missing = importDbTypes(this._parser, this.updateSchemaType.bind(this));
    if (missing.length > 0 && !registry.loaded) {
      throw new Error(`Could not retrieve types yet: ${missing}`);
    }
    const { typeDefs, resolvers, removed } = withoutUnknownTypes(
      this.typeDefs,
      this.resolvers,
    );
    if (removed.join() !== this._removed) {
      this._removed = removed.join();
      if (removed.length > 0) {
        ConduitGrpcSdk.Logger.warn(`Not available in GraphQL: ${removed.join(', ')}`);
      }
    }

    const prevServer = this._apolloServer;
    const server = new ApolloServer({
      typeDefs,
      resolvers,
      persistedQueries: false,
      // on by default outside production, and starts with the original error's text
      includeStacktraceInErrorResponses: false,
      //todo look into
      // @ts-ignore
      plugins: [cookiePlugin],
    });
    this._apolloServer = server;
    server
      .start()
      .then(() => {
        this._apollo = expressMiddleware(server, {
          context: async ({ req, res }) => {
            const context = (req as any).conduit || {};
            const headers = req.headers;
            const cookies = req.cookies || {};
            const remoteAddress = req.socket?.remoteAddress;
            return {
              context,
              headers,
              remoteAddress,
              cookies,
              setCookie: [],
              removeCookie: [],
              res,
            };
          },
        });
        if (prevServer && prevServer !== server) {
          prevServer.stop().catch(() => {});
        }
      })
      .catch(error => ConduitGrpcSdk.Logger.error(error));
  }

  generateType(
    name: string,
    fields: ConduitModel | ConduitReturn,
    dbTypeRefresh = false,
  ) {
    const typeExists = this.typeDefs.includes('type ' + name + ' ');
    if (typeExists && !dbTypeRefresh) return;
    const self = this;
    const parseResult: ParseResult = this._parser.extractTypes(name, fields, false);
    // a schema whose fields are all hidden: as unknown as one that does not exist
    if (dbTypeRefresh && isEmptyType(parseResult.typeString)) {
      parseResult.typeString = '';
      delete this.resolvers[name];
    }
    if (typeExists) {
      const start = this.types.indexOf(`type ${name} `);
      const end = this.types.indexOf('\n', start);
      this.types =
        this.types.substring(0, start) +
        parseResult.typeString +
        this.types.substring(end);
    } else {
      this.types += parseResult.typeString;
    }
    parseResult.relationFields.forEach(field => this._relationFields.add(field));

    for (const resolveGroup in parseResult.parentResolve) {
      if (!parseResult.parentResolve.hasOwnProperty(resolveGroup)) continue;
      if (!self.resolvers[resolveGroup]) {
        self.resolvers[resolveGroup] = {};
      }
      for (const resolverFunction in parseResult.parentResolve[resolveGroup]) {
        if (!parseResult.parentResolve[resolveGroup].hasOwnProperty(resolverFunction))
          continue;
        if (!self.resolvers[resolveGroup][resolverFunction]) {
          self.resolvers[resolveGroup][resolverFunction] =
            parseResult.parentResolve[resolveGroup][resolverFunction];
        }
      }
    }
  }

  generateAction(input: ConduitRouteOptions, returnType: string) {
    // todo refine this, simply replacing : with empty is too dumb
    let cleanPath: string = input.path;
    while (cleanPath.indexOf('-') !== -1) {
      cleanPath = cleanPath.replace('-', '');
    }
    while (cleanPath.indexOf(':') !== -1) {
      cleanPath = cleanPath.replace(':', '');
    }
    let pathName: string[] = cleanPath.split('/');
    if (
      pathName[pathName.length - 1].length === 0 ||
      pathName[pathName.length - 1] === ''
    ) {
      pathName = pathName.slice(0, pathName.length - 1);
    } else {
      pathName = pathName.slice(0, pathName.length);
    }
    let uniqueName: string = '';
    pathName.forEach(r => {
      uniqueName += r.slice(0, 1).toUpperCase() + r.slice(1);
    });
    const name = input.name ? input.name : input.action.toLowerCase() + uniqueName;

    let params = '';
    if (input.bodyParams || input.queryParams || input.urlParams) {
      if (!isEmpty(input.bodyParams)) {
        const parseResult: ParseResult = this._parser.extractTypes(
          name + 'Request',
          input.bodyParams!,
          true,
        );
        this.types += parseResult.typeString;
        params += (params.length > 1 ? ',' : '') + 'params' + ':';
        params += name + 'Request';
      }

      if (input.queryParams) {
        params = processParams(input.queryParams, params);
      }

      if (input.urlParams) {
        params = processParams(input.urlParams, params);
      }
      if (params) params = '(' + params + ')';
    }

    let description = '';
    if (input.description) {
      description = `""" ${input.description}`;
      if (Array.isArray(input.errors) && input.errors.length > 0) {
        description += `\n\nPossible errors:\n\n`;
        input.errors.forEach((err: { conduitCode: string; description: string }) => {
          description += `- ${err.conduitCode}: ${err.description}\n\n`;
        });
      }
      description += ' """ ';
    }

    const finalName = description + name + params + ':' + returnType;
    if (input.action === ConduitRouteActions.GET && !this.queries.includes(finalName)) {
      this.queries += ' ' + finalName;
    } else if (
      input.action !== ConduitRouteActions.GET &&
      !this.mutations.includes(finalName)
    ) {
      this.mutations += ' ' + finalName;
    }
    return name;
  }

  generateQuerySchema() {
    if (this.queries.length > 1) {
      return 'type Query { ' + this.queries + ' }';
    }
    return '';
  }

  generateMutationSchema() {
    if (this.mutations.length > 1) {
      return 'type Mutation { ' + this.mutations + ' }';
    } else {
      return '';
    }
  }

  generateSchema() {
    this.typeDefs =
      this.types + ' ' + this.generateQuerySchema() + ' ' + this.generateMutationSchema();
  }

  /** The relations whose fields an operation asks for. */
  private selectedPopulation(info: GraphQLResolveInfo) {
    const selection = parseResolveInfo(info) as ResolveTree | null;
    if (!selection) return undefined;
    const type = getNamedType(info.returnType);
    const isDocument = isObjectType(type) && '_id' in type.getFields();
    return findPopulation(selection.fieldsByTypeName, this._relationFields, isDocument);
  }

  registerConduitRoute(route: ConduitRoute) {
    if (!this.routeChanged(route)) return;
    const key = `${route.input.action}-${route.input.path}`;
    const registered = this._registeredRoutes.has(key);
    this._registeredRoutes.set(key, route);
    if (!registered) {
      this.addConduitRoute(route);
      if (this.metrics?.registeredRoutes) {
        ConduitGrpcSdk.Metrics?.increment(this.metrics.registeredRoutes.name, 1, {
          transport: 'graphql',
        });
      }
    }
  }

  protected _refreshRouter() {
    this.addConduitRoutes();
    // GraphQL answers 404 until its first server runs
    this.scheduleApolloRefresh(this._apollo ? undefined : 0);
  }

  private addConduitRoutes() {
    this.initialize();
    this._registeredRoutes.forEach(route => {
      // we should probably implement some kind of caching for this
      // so it does not recalculate the types for the routes that have not changed
      // but it needs to be done carefully
      this.addConduitRoute(route);
    });
  }

  private initialize() {
    this._parser.reset();
    this._relationFields.clear();
    this.createRouter();
    this.resolvers = {
      Date: new GraphQLScalarType({
        name: 'Date',
        description: 'Date custom scalar type',
        parseValue: toIsoDate,
        serialize(value) {
          return value; // value sent to the client
        },
        parseLiteral: ast =>
          toIsoDate(
            ast.kind === Kind.INT
              ? Number(ast.value)
              : ast.kind === Kind.STRING
                ? ast.value
                : null,
          ),
      }),
      JSON: GraphQLJSON,
      // the name is historical: these fields can hold lists too, as over REST
      JSONObject: new GraphQLScalarType({
        ...GraphQLJSON.toConfig(),
        name: 'JSONObject',
        description: 'JSON object or list',
      }),
      Number: new GraphQLScalarType({
        name: 'Number',
        description: 'Number custom scalar type, is either int or float',
        parseValue(value) {
          // maybe wrong
          if (typeof value === 'string') {
            if (Number.isInteger(value)) {
              return Number.parseInt(value);
            } else if (!Number.isNaN(value)) {
              return Number.parseFloat(value);
            }
          } else {
            return value;
          }
        },
        serialize(value) {
          if (typeof value === 'string') {
            if (Number.isInteger(value)) {
              return Number.parseInt(value);
            } else if (!Number.isNaN(value)) {
              return Number.parseFloat(value);
            }
          } else {
            return value;
          }
        },
        parseLiteral(ast) {
          if (ast.kind === Kind.INT || ast.kind === Kind.FLOAT) {
            return Number(ast.value);
          } else if (ast.kind === Kind.STRING) {
            if (Number.isInteger(ast.value)) {
              return Number.parseInt(ast.value);
            } else if (!Number.isNaN(ast.value)) {
              return Number.parseFloat(ast.value);
            }
          }
          return null;
        },
      }),
    };
    this.typeDefs = ` `;
    this.types = 'scalar Date\nscalar Number\nscalar JSONObject\nscalar JSON\n';
    this.queries = '';
    this.mutations = '';
    const self = this;

    this._expressRouter!.use('/', (req: Request, res: Response, next: NextFunction) => {
      if (self._apollo) {
        self._apollo(req, res, next);
      } else {
        next();
      }
    });
  }

  private constructQuery(actionName: string, route: ConduitRoute) {
    (this.resolvers['Query'] ??= {})[actionName] = async (
      _parent: Indexable,
      args: Indexable,
      context: any,
      info: GraphQLResolveInfo,
    ) => {
      try {
        const { caching, cacheAge, scope } = extractCachingGql(
          route,
          context.headers['cache-control'],
        );
        if (caching) {
          //@ts-ignore
          info.cacheControl.setCacheHint({ maxAge: cacheAge, scope });
        }
        const request = this.buildRequest(route, args, context, info);
        await this.preHandle(route.input, request, request.clientIp);
        if (!caching) {
          return this.readResult(await route.executeRequest(request), route, context);
        }
        // apart from REST, whose lists have another shape
        const hashKey = createHashKey(
          `graphql:${route.input.path}`,
          request.context!,
          request.params!,
        );
        const cached = await this.findInCache(hashKey).catch(() => null);
        if (cached) return JSON.parse(cached);
        const response = await route.executeRequest(request);
        const { statusCode, headers } = extractResponseMeta(response);
        const result = this.readResult(response, route, context);
        if ((statusCode ?? 200) < 300 && Object.keys(headers).length === 0) {
          this.storeInCache(hashKey, result, cacheAge!);
        }
        return result;
      } catch (err) {
        return errorHandler(err);
      }
    };
  }

  private constructMutation(actionName: string, route: ConduitRoute) {
    (this.resolvers['Mutation'] ??= {})[actionName] = async (
      _parent: Indexable,
      args: Indexable,
      context: any,
      info: GraphQLResolveInfo,
    ) => {
      try {
        const request = this.buildRequest(route, args, context, info);
        await this.preHandle(route.input, request, request.clientIp);
        return this.readResult(await route.executeRequest(request), route, context);
      } catch (err) {
        return errorHandler(err);
      }
    };
  }

  /**
   * The request of one operation as REST builds it: validated before the middlewares run,
   * which get its parameters too, and apart from the other operations of the document.
   */
  private buildRequest(
    route: ConduitRoute,
    args: Indexable,
    shared: Indexable,
    info: GraphQLResolveInfo,
  ): ConduitRouteParameters {
    const { input } = route;
    const { params: body, ...others } = args;
    const populate = this.selectedPopulation(info);
    if (populate && input.queryParams?.populate) others.populate = populate;
    const queryParams: Indexable = {};
    const urlParams: Indexable = {};
    for (const [name, value] of Object.entries(others)) {
      (input.urlParams?.[name] ? urlParams : queryParams)[name] = value;
    }
    const unknownKeys =
      input.strictParams === true
        ? 'strict'
        : input.strictParams === false
          ? 'passthrough'
          : 'strip';
    const validate = (
      values: Indexable,
      definition: Params | undefined,
      coerce: boolean,
    ) =>
      definition ? validateParams(values, definition, { unknownKeys, coerce }) : values;
    const bodyParams = validate(body ?? {}, input.bodyParams, false);
    const validQuery = validate(queryParams, input.queryParams, true);
    const validUrl = validate(urlParams, input.urlParams, true);
    return {
      ...shared,
      context: { ...shared.context },
      path: input.path,
      // the fields of the body stand next to the others, as in REST
      params: {
        ...(populate ? { populate } : {}),
        ...bodyParams,
        ...validQuery,
        ...validUrl,
      },
      urlParams: validUrl,
      queryParams: validQuery,
      bodyParams,
      clientIp: extractClientIp(shared.headers, shared.remoteAddress),
    } as unknown as ConduitRouteParameters;
  }

  /** What a handler answered, as the resolvers of the fields expect it. */
  private readResult(response: any, route: ConduitRoute, shared: Indexable) {
    shared.setCookie.push(...(response.setCookies ?? []));
    shared.removeCookie.push(...(response.removeCookies ?? []));
    let result = response.result ? response.result : response;
    if (result === response) stripResponseMeta(result, extractResponseMeta(response));
    if (typeof result === 'string') {
      try {
        // Handle gRPC route responses
        result = JSON.parse(result);
      } catch {
        // Nest plain string responses
        result = { result: this.extractResult(route.returnTypeFields as string, result) };
      }
    }
    return isArray(result) ? { result } : result;
  }

  /** Parses what was added to the given types, queries and mutations. */
  private assertValidSyntax(types: string, queries: string, mutations: string) {
    const added = (now: string, before: string) => now.slice(before.length).trim();
    const fields = added(this.queries, queries) + ' ' + added(this.mutations, mutations);
    const source =
      added(this.types, types) + (fields.trim() ? ` type Query { ${fields} }` : '');
    if (source.trim()) parse(source, { noLocation: true });
  }

  private addConduitRoute(route: ConduitRoute) {
    const { types, queries, mutations } = this;
    const resolvers = new Set(Object.keys(this.resolvers));
    let actionName: string;
    try {
      this.generateType(route.returnTypeName, route.returnTypeFields);
      actionName = this.generateAction(route.input, route.returnTypeName);
      const operation =
        route.input.action === ConduitRouteActions.GET ? 'Query' : 'Mutation';
      if (this.resolvers[operation]?.[actionName]) {
        throw new Error(`another route is called ${actionName} too`);
      }
      this.assertValidSyntax(types, queries, mutations);
    } catch (err) {
      // one route that GraphQL cannot express would fail the schema of all the others
      ConduitGrpcSdk.Logger.warn(
        `${route.input.action} ${route.input.path} is not available in GraphQL: ${(err as Error).message}`,
      );
      Object.assign(this, { types, queries, mutations });
      for (const name of Object.keys(this.resolvers)) {
        if (!resolvers.has(name)) delete this.resolvers[name];
      }
      return;
    }
    this.generateSchema();

    if (route.input.action === ConduitRouteActions.GET) {
      this.constructQuery(actionName, route);
    } else {
      this.constructMutation(actionName, route);
    }
  }

  private scheduleApolloRefresh(delayMs = APOLLO_REFRESH_DELAY_MS) {
    if (this._apolloRefreshTimeout) {
      clearTimeout(this._apolloRefreshTimeout);
      this._apolloRefreshTimeout = null;
    }
    this._apolloRefreshTimeout = setTimeout(() => {
      this._apolloRefreshTimeout = null;
      try {
        this.refreshGQLServer();
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
        // the database schemas may not be loaded yet, which nothing announces
        this.scheduleApolloRefresh(
          Math.min(Math.max(delayMs * 2, APOLLO_REFRESH_DELAY_MS), 60_000),
        );
      }
    }, delayMs);
  }

  shutDown() {
    TypeRegistry.removeTransport('graphql');
    super.shutDown();
    if (this._apolloRefreshTimeout) {
      clearTimeout(this._apolloRefreshTimeout);
    }
    this._apolloServer?.stop().catch(() => {});
    delete this._apolloServer;
    delete this._apollo;
  }

  updateSchemaType(typeName: string, typeFields: ConduitModel, refresh = true) {
    this.generateType(typeName, typeFields, true);
    this.generateSchema();
    if (refresh) {
      // refresh on schema type update (TypeRegistry)
      // false on refreshGQLServer() -> importDbTypes() -> updateSchemaType()
      this.scheduleApolloRefresh();
    }
  }
}
