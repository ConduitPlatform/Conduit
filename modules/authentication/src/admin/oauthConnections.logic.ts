import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import {
  connectionCallbackUrl,
  connectionSlugError,
  DEFAULT_CONNECTION_SCOPES,
  normalizeScopes,
} from '../handlers/connections/connection.logic.js';
import { normalizeIssuerInput } from '../handlers/connections/discovery.logic.js';
import {
  OutboundUrlError,
  validateOutboundUrl,
} from '../handlers/connections/ssrf.logic.js';
import { isRecord } from '../utils/common.logic.js';

export const CONNECTION_TYPES = ['conduit', 'oidc'] as const;
export type ConnectionType = (typeof CONNECTION_TYPES)[number];

function invalid(message: string): never {
  throw new ModuleError({ ...errors.OAUTH_CONNECTION_INVALID, message });
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') {
    invalid(`${field} must be a non-empty string`);
  }
  if (value.trim().length > max) invalid(`${field} must be at most ${max} characters`);
  return value.trim();
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') invalid(`${field} must be a boolean`);
  return value;
}

/** An issuer URL as stored: trimmed (a trailing slash is kept, discovery decides), acceptable for outbound requests. */
export function readIssuerUrl(value: unknown, allowPrivateHosts: boolean): string {
  const issuer = normalizeIssuerInput(text(value, 'issuerUrl', 2048));
  try {
    const url = validateOutboundUrl(issuer, { allowPrivateHosts });
    if (url.search !== '') invalid('issuerUrl must not have a query string');
  } catch (e) {
    if (e instanceof OutboundUrlError) invalid(`issuerUrl ${e.message}`);
    throw e;
  }
  return issuer;
}

function readType(value: unknown): ConnectionType {
  if (!(CONNECTION_TYPES as readonly unknown[]).includes(value)) {
    invalid(`type must be one of: ${CONNECTION_TYPES.join(', ')}`);
  }
  return value as ConnectionType;
}

function readScopes(value: unknown): string[] {
  const scopes = normalizeScopes(value);
  if (typeof scopes === 'string') invalid(scopes);
  return scopes;
}

function readIcon(value: unknown): string | null {
  if (value === null || value === '') return null;
  return text(value, 'icon', 2048);
}

export type ConnectionFields = {
  displayName: string;
  icon: string | null;
  connectionType: ConnectionType;
  issuerUrl: string;
  clientId: string;
  scopes: string[];
  trustEmail: boolean;
  accountLinking: boolean;
  enabled: boolean;
};

/** The fields to store for a new connection (the secret is handled by the caller). */
export function buildConnectionCreate(
  input: unknown,
  options: { allowPrivateHosts: boolean },
): ConnectionFields & { slug: string; clientSecret: string } {
  if (!isRecord(input)) invalid('body must be an object');
  const slugError = connectionSlugError(input.slug);
  if (slugError) invalid(slugError);
  return {
    slug: input.slug as string,
    displayName: text(input.displayName, 'displayName', 100),
    icon: input.icon === undefined ? null : readIcon(input.icon),
    connectionType: input.type === undefined ? 'conduit' : readType(input.type),
    issuerUrl: readIssuerUrl(input.issuerUrl, options.allowPrivateHosts),
    clientId: text(input.clientId, 'clientId', 256),
    clientSecret: text(input.clientSecret, 'clientSecret', 4096),
    scopes:
      input.scopes === undefined
        ? [...DEFAULT_CONNECTION_SCOPES]
        : readScopes(input.scopes),
    trustEmail:
      input.trustEmail === undefined ? false : flag(input.trustEmail, 'trustEmail'),
    accountLinking:
      input.accountLinking === undefined
        ? false
        : flag(input.accountLinking, 'accountLinking'),
    enabled: input.enabled === undefined ? true : flag(input.enabled, 'enabled'),
  };
}

/**
 * The patch of an update. The slug cannot change; the client secret is write-only (an
 * empty value leaves it alone); a changed issuer drops the cached discovery.
 */
export function buildConnectionPatch(
  existing: { slug: string; issuerUrl: string },
  input: unknown,
  options: { allowPrivateHosts: boolean },
): { patch: Record<string, unknown>; issuerChanged: boolean } {
  if (!isRecord(input)) invalid('body must be an object');
  if (input.slug !== undefined && input.slug !== existing.slug) {
    invalid('slug cannot be changed');
  }
  const patch: Record<string, unknown> = {};
  if (input.displayName !== undefined) {
    patch.displayName = text(input.displayName, 'displayName', 100);
  }
  if (input.icon !== undefined) patch.icon = readIcon(input.icon);
  if (input.type !== undefined) patch.connectionType = readType(input.type);
  if (input.clientId !== undefined)
    patch.clientId = text(input.clientId, 'clientId', 256);
  if (typeof input.clientSecret === 'string' && input.clientSecret !== '') {
    patch.clientSecret = text(input.clientSecret, 'clientSecret', 4096);
  }
  if (input.scopes !== undefined) patch.scopes = readScopes(input.scopes);
  for (const field of ['trustEmail', 'accountLinking', 'enabled'] as const) {
    if (input[field] !== undefined) patch[field] = flag(input[field], field);
  }
  let issuerChanged = false;
  if (input.issuerUrl !== undefined) {
    const issuerUrl = readIssuerUrl(input.issuerUrl, options.allowPrivateHosts);
    if (issuerUrl !== existing.issuerUrl) {
      issuerChanged = true;
      patch.issuerUrl = issuerUrl;
      patch.discovery = null;
      patch.discoveryFetchedAt = null;
    }
  }
  return { patch, issuerChanged };
}

export type ConnectionRecord = {
  _id: unknown;
  slug: string;
  displayName: string;
  icon?: string | null;
  connectionType: string;
  issuerUrl: string;
  clientId: string;
  clientSecret?: string | null;
  scopes?: unknown;
  trustEmail?: boolean;
  accountLinking?: boolean;
  enabled?: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
};

/** The admin contract shape: the secret never leaves, only whether one is set. */
export function toConnectionDto(
  connection: ConnectionRecord,
  extra: { hostUrl: unknown; linkedUsers: number },
) {
  return {
    _id: String(connection._id),
    slug: connection.slug,
    displayName: connection.displayName,
    icon: connection.icon ?? null,
    type: connection.connectionType,
    issuerUrl: connection.issuerUrl,
    clientId: connection.clientId,
    hasClientSecret:
      typeof connection.clientSecret === 'string' && connection.clientSecret !== '',
    scopes: Array.isArray(connection.scopes) ? connection.scopes : [],
    trustEmail: connection.trustEmail === true,
    accountLinking: connection.accountLinking === true,
    enabled: connection.enabled !== false,
    linkedUsers: extra.linkedUsers,
    callbackUrl: connectionCallbackUrl(extra.hostUrl, connection.slug),
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  };
}

/** A linked identity as the user admin route lists it. */
export function toExternalIdentityDto(
  identity: {
    _id: unknown;
    connection: unknown;
    sub: string;
    email?: string | null;
    linkedAt: unknown;
  },
  connection: { _id: unknown; slug: string; displayName: string } | null,
) {
  return {
    _id: String(identity._id),
    connection: connection
      ? {
          _id: String(connection._id),
          slug: connection.slug,
          displayName: connection.displayName,
        }
      : { _id: String(identity.connection), slug: '', displayName: '' },
    sub: identity.sub,
    email: identity.email ?? null,
    linkedAt: identity.linkedAt,
  };
}
