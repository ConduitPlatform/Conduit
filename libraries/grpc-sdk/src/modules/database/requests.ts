import { Query } from '../../types/db.js';
import { getLogger } from '../../utilities/GrpcSdkContext.js';
import { AuthzOptions, PopulateAuthzOptions } from '../../types/options.js';
import type { FindManyOptions, FindOneOptions } from './types.js';

/**
 * Builders for the query messages, shared by the one-off calls on
 * `DatabaseProvider` and the same calls made inside a `DatabaseTransaction`.
 */

export type CountDocumentsOptions = AuthzOptions & { readPreference?: string };

function toPopulateArray(populate?: string | string[]): string[] {
  if (!populate) return [];
  return Array.isArray(populate) ? populate : [populate];
}

function constructSortObj(sort: string[]) {
  const sortObj: { [field: string]: -1 | 1 } = {};
  sort.forEach((sortVal: string) => {
    sortVal = sortVal.trim();
    if (sortVal.indexOf('-') !== -1) {
      sortObj[sortVal.substring(1)] = -1;
    } else {
      sortObj[sortVal] = 1;
    }
  });
  return sortObj;
}

function findUndefinedPath(value: unknown, path: string): string | undefined {
  if (value === undefined) return path;
  if (value === null || typeof value !== 'object') return undefined;
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return undefined;
  for (const [key, child] of Object.entries(value)) {
    const found = findUndefinedPath(child, path ? `${path}.${key}` : key);
    if (found !== undefined) return found;
  }
  return undefined;
}

const MAX_WARNED_SITES = 500;
const warnedSites = new Set<string>();

/**
 * `document`: serialised as given.
 * `readFilter`: undefined values are warned about and dropped (rejected in strict mode).
 * `writeFilter`: undefined values are rejected, as dropping them would widen the match.
 */
export type QueryKind = 'document' | 'readFilter' | 'writeFilter';

export function processQuery<T>(
  query: Query<T> | Query<T>[],
  kind: QueryKind = 'document',
) {
  if (kind !== 'document') {
    const undefinedPath = findUndefinedPath(query, '');
    if (undefinedPath !== undefined) {
      const message = `Filter for ${undefinedPath || '<root>'} contains an undefined value`;
      if (kind === 'writeFilter' || process.env.CONDUIT_STRICT_QUERY_VALUES === 'true') {
        throw new Error(message);
      }
      const caller = (new Error().stack ?? '')
        .split('\n')
        .slice(1)
        .find(line => !line.includes('/modules/database/requests.'));
      const site = `${undefinedPath}@${caller?.trim()}`;
      if (!warnedSites.has(site) && warnedSites.size < MAX_WARNED_SITES) {
        warnedSites.add(site);
        getLogger().warn(message);
      }
    }
  }
  return JSON.stringify(query);
}

export function findOneRequest<T>(
  schemaName: string,
  query: Query<T>,
  options?: FindOneOptions,
) {
  const o = options ?? {};
  return {
    schemaName,
    query: processQuery(query, 'readFilter'),
    ...o,
    select: o.select === null ? undefined : o.select,
    populate: toPopulateArray(o.populate),
  };
}

export function findManyRequest<T>(
  schemaName: string,
  query: Query<T>,
  options?: FindManyOptions,
) {
  const o: FindManyOptions = { ...(options ?? {}) };
  if (typeof o.sort === 'string') o.sort = [o.sort];
  const sortObj = Array.isArray(o.sort) ? constructSortObj(o.sort) : o.sort;
  return {
    schemaName,
    query: processQuery(query, 'readFilter'),
    ...o,
    select: o.select === null ? undefined : o.select,
    sort: sortObj,
    populate: toPopulateArray(o.populate),
  };
}

export function queryRequest<T>(
  schemaName: string,
  query: Query<T> | Query<T>[],
  options?: AuthzOptions | CountDocumentsOptions,
  kind: QueryKind = 'document',
) {
  return {
    schemaName,
    query: processQuery(query, kind),
    ...(options ?? {}),
  };
}

export function updateRequest<T>(
  schemaName: string,
  id: string,
  document: Query<T>,
  options?: PopulateAuthzOptions,
) {
  const o = options ?? {};
  return {
    schemaName,
    id,
    query: processQuery(document),
    userId: o.userId,
    scope: o.scope,
    populate: toPopulateArray(o.populate),
    suppressEvent: o.suppressEvent,
  };
}

export function updateManyRequest<T>(
  schemaName: string,
  filterQuery: Query<T>,
  query: Query<T>,
  options?: PopulateAuthzOptions,
) {
  const o = options ?? {};
  return {
    schemaName,
    filterQuery: processQuery(filterQuery, 'writeFilter'),
    query: processQuery(query),
    userId: o.userId,
    scope: o.scope,
    populate: toPopulateArray(o.populate),
    suppressEvent: o.suppressEvent,
  };
}
