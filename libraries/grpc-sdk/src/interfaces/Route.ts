import { allowedTypes, ConduitModel, ConduitValidationRules, TYPE } from './Model.js';
import { Indexable } from './Indexable.js';

export interface ModuleErrorDefinition {
  grpcCode: number;
  conduitCode: string;
  message: string;
  description: string;
}

export interface ConduitRouteParameters {
  params?: Indexable;
  path?: string;
  headers: Indexable;
  context?: Indexable;
  cookies?: Indexable;
  bodyParams?: Indexable;
  urlParams?: Indexable;
  queryParams?: Indexable;
  rawHeaders?: string[];
  rawBody?: Buffer;
  clientIp?: string;
}

type AllowedTypes = TYPE.String | TYPE.Number | TYPE.Boolean | TYPE.Date | TYPE.ObjectId;

export type ConduitUrlParam =
  | AllowedTypes
  | { type: AllowedTypes; required?: boolean; validate?: ConduitValidationRules };
export type ConduitQueryParam =
  | ConduitUrlParam
  | AllowedTypes[]
  | { type: AllowedTypes[]; required: boolean; validate?: ConduitValidationRules }
  | { type: AllowedTypes; required?: boolean; validate?: ConduitValidationRules }[];

export type ConduitUrlParams = {
  [field in string]: ConduitUrlParam;
};

export type ConduitQueryParams = {
  [field in string]: ConduitQueryParam;
};

export type ConduitReturnField =
  | keyof typeof TYPE
  | TYPE
  | ConduitModel
  | {
      [key: string]: TYPE | TYPE[] | ConduitModel | ConduitModel[];
    };

export type ConduitReturnModel = {
  [field: string]: ConduitReturnField | allowedTypes | allowedTypes[] | string | string[];
};

export type ConduitReturn = ConduitReturnField | ConduitReturnModel | string;

export enum ConduitRouteActions {
  GET = 'GET',
  POST = 'POST',
  UPDATE = 'PUT',
  PATCH = 'PATCH',
  DELETE = 'DELETE',
}

export interface RateLimitOptions {
  maxRequests: number;
  /** Window length in seconds */
  resetInterval: number;
}

export interface ConduitRouteOptions {
  queryParams?: ConduitQueryParams;
  bodyParams?: ConduitModel;
  urlParams?: ConduitUrlParams;
  action: ConduitRouteActions;
  path: string;
  name?: string;
  description?: string;
  middlewares?: string[];
  cacheControl?: string;
  mcp?: boolean;
  errors?: ModuleErrorDefinition[];
  /**
   * How unknown body/query/url keys are handled during Zod validation:
   * - `true`: reject with USER_INPUT_ERROR (strict mode)
   * - `false`: allow through to the handler (passthrough)
   * - unset: strip unknown keys from validated params (default; prevents pollution without errors)
   */
  strictParams?: boolean;
  /** Per-route rate limit (per client IP). Fails closed if Redis is unavailable. */
  rateLimit?: RateLimitOptions;
  /**
   * When true, the raw request body bytes are forwarded to the handler
   * as `rawBody` on `ParsedRouterRequest`.
   *
   * Supported for `application/json` and `application/x-www-form-urlencoded`
   * content types. Intended for webhook signature verification only. The raw
   * body bypasses Zod body validation — handlers must verify the signature
   * and validate the payload themselves.
   */
  captureRawBody?: boolean;
  /**
   * When true, raw HTTP headers with original casing are forwarded as
   * `rawHeaders` on `ParsedRouterRequest`. Intended for webhook signature
   * verification. Sanitized against post-middleware headers — headers stripped
   * by security middleware are excluded.
   */
  captureRawHeaders?: boolean;
  /**
   * Whether module-tools hydrates context.user from the user id of a verified access token.
   * Defaults to true.
   *
   * DEPRECATION: the default-true behavior is deprecated. The default flips to false in the
   * next major version; modules will call grpcSdk.authentication.getUser explicitly. Set
   * this to false now on routes that do not need context.user, and call getUser yourself
   * on those that do.
   */
  hydrateUser?: boolean;
}

export interface ConduitRouteObject {
  options: ConduitRouteOptions;
  returns: {
    name: string;
    fields: ConduitReturn;
  };
  grpcFunction: string;
}
