import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

export const OAUTH_CLIENT_TYPES = ['confidential', 'public'] as const;
export type OAuthClientType = (typeof OAUTH_CLIENT_TYPES)[number];

export const TOKEN_ENDPOINT_AUTH_METHODS = [
  'client_secret_basic',
  'client_secret_post',
  'none',
] as const;
export type TokenEndpointAuthMethod = (typeof TOKEN_ENDPOINT_AUTH_METHODS)[number];

export const OAUTH_CLIENT_SCOPES = ['openid', 'profile', 'email', 'offline_access'];
export const MAX_REDIRECT_URIS = 20;
export const MAX_REDIRECT_URI_LENGTH = 2048;
export const MAX_NAME_LENGTH = 100;

export interface OAuthClientFields {
  name: string;
  logo?: string | null;
  type: OAuthClientType;
  redirectUris: string[];
  allowedScopes: string[];
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  firstParty: boolean;
  disabled: boolean;
}

/** As stored: the type lives in `clientType` (a model field named `type` collides). */
export interface OAuthClientRecord extends Omit<OAuthClientFields, 'type'> {
  clientType: OAuthClientType;
  _id: string;
  realm?: string | null;
  clientId: string;
  createdAt: Date;
  updatedAt: Date;
}

function invalid(message: string): never {
  throw new ModuleError({ ...errors.OAUTH_CLIENT_INVALID, message });
}

export function generateClientId(): string {
  return randomBytes(18).toString('base64url');
}

export function generateClientSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function hashClientSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function verifyClientSecret(secret: string, hash: string): boolean {
  const actual = Buffer.from(hashClientSecret(secret), 'hex');
  const expected = Buffer.from(hash ?? '', 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

export function validateRedirectUri(uri: unknown, type: OAuthClientType): string {
  if (typeof uri !== 'string' || uri.length === 0) {
    invalid('Redirect URIs must be non-empty strings');
  }
  if (uri.length > MAX_REDIRECT_URI_LENGTH) {
    invalid(`Redirect URIs can have at most ${MAX_REDIRECT_URI_LENGTH} characters`);
  }
  if (uri.includes('#')) invalid(`Redirect URI ${uri} must not contain a fragment`);
  if (uri.includes('*')) invalid(`Redirect URI ${uri} must not contain wildcards`);
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return invalid(`Redirect URI ${uri} is not an absolute URI`);
  }
  if (url.protocol === 'https:') {
    if (!url.hostname) invalid(`Redirect URI ${uri} has no host`);
    return uri;
  }
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(url.hostname)) {
      invalid(`Redirect URI ${uri} must use https (http is allowed for loopback only)`);
    }
    return uri;
  }
  const scheme = url.protocol.slice(0, -1);
  if (type === 'public' && scheme.includes('.')) return uri;
  return invalid(
    type === 'public'
      ? `Redirect URI ${uri} must use https, loopback http or a private-use scheme containing a dot`
      : `Redirect URI ${uri} must use https (loopback and custom schemes are for public clients)`,
  );
}

export function validateRedirectUris(uris: unknown, type: OAuthClientType): string[] {
  if (!Array.isArray(uris) || uris.length === 0) {
    invalid('At least one redirect URI is required');
  }
  if (uris.length > MAX_REDIRECT_URIS) {
    invalid(`At most ${MAX_REDIRECT_URIS} redirect URIs are allowed`);
  }
  return Array.from(new Set(uris.map(uri => validateRedirectUri(uri, type))));
}

export function validateScopes(scopes: unknown): string[] {
  if (!Array.isArray(scopes)) invalid('allowedScopes must be an array');
  const unique = Array.from(new Set(scopes as unknown[]));
  const unknown = unique.filter(
    scope => typeof scope !== 'string' || !OAUTH_CLIENT_SCOPES.includes(scope),
  );
  if (unknown.length > 0) {
    invalid(`Unsupported scopes: ${unknown.join(', ')}`);
  }
  if (!unique.includes('openid')) invalid('allowedScopes must include openid');
  return unique as string[];
}

export function validateName(name: unknown): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    invalid('name is required');
  }
  const trimmed = name.trim();
  if (trimmed.length > MAX_NAME_LENGTH) {
    invalid(`name can have at most ${MAX_NAME_LENGTH} characters`);
  }
  return trimmed;
}

/** Empty string and null clear the logo. */
export function validateLogo(logo: unknown): string | null {
  if (logo === undefined || logo === null || logo === '') return null;
  if (typeof logo !== 'string') invalid('logo must be a URL');
  let url: URL;
  try {
    url = new URL(logo);
  } catch {
    return invalid('logo must be an https URL');
  }
  if (url.protocol !== 'https:') invalid('logo must be an https URL');
  return logo;
}

export function validateType(type: unknown): OAuthClientType {
  if (!OAUTH_CLIENT_TYPES.includes(type as OAuthClientType)) {
    invalid("type must be 'confidential' or 'public'");
  }
  return type as OAuthClientType;
}

export function resolveAuthMethod(
  type: OAuthClientType,
  method: unknown,
): TokenEndpointAuthMethod {
  if (type === 'public') {
    if (method !== undefined && method !== null && method !== 'none') {
      invalid("Public clients must use tokenEndpointAuthMethod 'none'");
    }
    return 'none';
  }
  if (method === undefined || method === null) return 'client_secret_basic';
  if (method !== 'client_secret_basic' && method !== 'client_secret_post') {
    invalid(
      "Confidential clients must use tokenEndpointAuthMethod 'client_secret_basic' or 'client_secret_post'",
    );
  }
  return method;
}

export function buildClientCreate(input: Record<string, unknown>): OAuthClientFields {
  const type = validateType(input.type);
  return {
    name: validateName(input.name),
    logo: validateLogo(input.logo),
    type,
    redirectUris: validateRedirectUris(input.redirectUris, type),
    allowedScopes:
      input.allowedScopes === undefined
        ? [...OAUTH_CLIENT_SCOPES]
        : validateScopes(input.allowedScopes),
    tokenEndpointAuthMethod: resolveAuthMethod(type, input.tokenEndpointAuthMethod),
    firstParty: input.firstParty === true,
    disabled: input.disabled === true,
  };
}

export const PATCHABLE_FIELDS = [
  'name',
  'logo',
  'redirectUris',
  'allowedScopes',
  'tokenEndpointAuthMethod',
  'firstParty',
  'disabled',
] as const;

export function buildClientPatch(
  existing: Pick<OAuthClientFields, 'type'>,
  input: Record<string, unknown>,
): Partial<OAuthClientFields> {
  if (input.type !== undefined && input.type !== existing.type) {
    invalid('type cannot be changed after creation');
  }
  const patch: Partial<OAuthClientFields> = {};
  if (input.name !== undefined) patch.name = validateName(input.name);
  if (input.logo !== undefined) patch.logo = validateLogo(input.logo);
  if (input.redirectUris !== undefined) {
    patch.redirectUris = validateRedirectUris(input.redirectUris, existing.type);
  }
  if (input.allowedScopes !== undefined) {
    patch.allowedScopes = validateScopes(input.allowedScopes);
  }
  if (input.tokenEndpointAuthMethod !== undefined) {
    patch.tokenEndpointAuthMethod = resolveAuthMethod(
      existing.type,
      input.tokenEndpointAuthMethod,
    );
  }
  if (input.firstParty !== undefined) patch.firstParty = input.firstParty === true;
  if (input.disabled !== undefined) patch.disabled = input.disabled === true;
  return patch;
}

export function toOAuthClientDto(client: OAuthClientRecord) {
  return {
    _id: String(client._id),
    realm: client.realm ? String(client.realm) : null,
    clientId: client.clientId,
    name: client.name,
    logo: client.logo ?? null,
    type: client.clientType,
    redirectUris: [...client.redirectUris],
    allowedScopes: [...client.allowedScopes],
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    firstParty: client.firstParty === true,
    disabled: client.disabled === true,
    createdAt: client.createdAt,
    updatedAt: client.updatedAt,
  };
}
