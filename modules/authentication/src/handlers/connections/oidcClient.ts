import { createLocalJWKSet, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import {
  DiscoveryDocument,
  DiscoveryError,
  discoveryUrlFor,
  parseDiscoveryDocument,
  pickTokenAuthMethod,
} from './discovery.logic.js';
import { defaultOutboundHttp, GuardedResponse, OutboundHttp } from './guardedFetch.js';
import { jwksHasKid, mayRefetchJwks, parseJwks } from './jwks.logic.js';
import { OutboundUrlError, privateHostsAllowed } from './ssrf.logic.js';

const MAX_JWKS_CACHE_ENTRIES = 100;

function parseJson(response: GuardedResponse): unknown {
  try {
    return JSON.parse(response.body);
  } catch {
    throw new DiscoveryError('the response is not JSON');
  }
}

/** The failure reason that is safe to show to an admin (never a remote body). */
function reasonOf(e: unknown): string {
  if (e instanceof DiscoveryError || e instanceof OutboundUrlError) return e.message;
  return 'the request failed';
}

type TokenResponse = { id_token?: unknown; access_token?: unknown };

/**
 * Network side of a connection: discovery, JWKS, token endpoint and userinfo, all through
 * the guarded transport. Holds the JWKS cache of the process.
 */
export class OidcClient {
  private readonly jwksCache = new Map<
    string,
    { jwks: JSONWebKeySet; fetchedAt: number }
  >();
  private readonly jwksInflight = new Map<string, Promise<JSONWebKeySet>>();

  constructor(
    private readonly http: OutboundHttp = defaultOutboundHttp,
    private readonly allowPrivateHosts: () => boolean = () => privateHostsAllowed(),
  ) {}

  async fetchDiscovery(issuerUrl: string): Promise<DiscoveryDocument> {
    try {
      const response = await this.http(discoveryUrlFor(issuerUrl));
      if (response.status !== 200) {
        throw new DiscoveryError(`the issuer answered with status ${response.status}`);
      }
      return parseDiscoveryDocument(parseJson(response), issuerUrl, {
        allowPrivateHosts: this.allowPrivateHosts(),
      });
    } catch (e) {
      throw new ModuleError(errors.OAUTH_DISCOVERY_FAILED, reasonOf(e));
    }
  }

  /** A key resolver for jwtVerify that refetches an unknown kid at most every 30 s. */
  keyResolver(jwksUri: string): JWTVerifyGetKey {
    return async (protectedHeader, token) => {
      let entry = this.jwksCache.get(jwksUri);
      if (
        !entry ||
        (!jwksHasKid(entry.jwks, protectedHeader.kid) && mayRefetchJwks(entry.fetchedAt))
      ) {
        entry = await this.refreshJwks(jwksUri, entry);
      }
      return createLocalJWKSet(entry.jwks)(protectedHeader, token);
    };
  }

  private async refreshJwks(
    jwksUri: string,
    previous?: { jwks: JSONWebKeySet; fetchedAt: number },
  ): Promise<{ jwks: JSONWebKeySet; fetchedAt: number }> {
    let pending = this.jwksInflight.get(jwksUri);
    if (!pending) {
      pending = this.fetchJwks(jwksUri).finally(() => this.jwksInflight.delete(jwksUri));
      this.jwksInflight.set(jwksUri, pending);
    }
    try {
      const jwks = await pending;
      if (this.jwksCache.size >= MAX_JWKS_CACHE_ENTRIES) this.jwksCache.clear();
      const entry = { jwks, fetchedAt: Date.now() };
      this.jwksCache.set(jwksUri, entry);
      return entry;
    } catch (e) {
      if (previous) {
        // keep serving the old keys; the failed attempt still counts against the rate limit
        const entry = { jwks: previous.jwks, fetchedAt: Date.now() };
        this.jwksCache.set(jwksUri, entry);
        return entry;
      }
      throw new ModuleError(errors.OAUTH_PROVIDER_REQUEST_FAILED, reasonOf(e));
    }
  }

  private async fetchJwks(jwksUri: string): Promise<JSONWebKeySet> {
    const response = await this.http(jwksUri);
    if (response.status !== 200) {
      throw new DiscoveryError(
        `the JWKS endpoint answered with status ${response.status}`,
      );
    }
    return parseJwks(parseJson(response));
  }

  /** Redeems the authorization code. Returns the raw tokens; nothing is stored. */
  async exchangeCode(
    discovery: DiscoveryDocument,
    params: {
      clientId: string;
      clientSecret: string;
      code: string;
      redirectUri: string;
      codeVerifier: string;
    },
  ): Promise<{ idToken: string; accessToken?: string }> {
    const method = pickTokenAuthMethod(discovery.token_endpoint_auth_methods_supported);
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    });
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (method === 'client_secret_basic') {
      const credentials = `${encodeURIComponent(params.clientId)}:${encodeURIComponent(params.clientSecret)}`;
      headers.Authorization = `Basic ${Buffer.from(credentials).toString('base64')}`;
    } else {
      body.set('client_id', params.clientId);
      body.set('client_secret', params.clientSecret);
    }
    let response: GuardedResponse;
    try {
      response = await this.http(discovery.token_endpoint, {
        method: 'POST',
        headers,
        body: body.toString(),
      });
    } catch (e) {
      throw new ModuleError(errors.OAUTH_PROVIDER_REQUEST_FAILED, reasonOf(e));
    }
    if (response.status !== 200) {
      throw new ModuleError(
        errors.OAUTH_PROVIDER_AUTH_FAILED,
        `the token endpoint answered with status ${response.status}`,
      );
    }
    let tokens: TokenResponse;
    try {
      tokens = parseJson(response) as TokenResponse;
    } catch {
      throw new ModuleError(errors.OAUTH_PROVIDER_AUTH_FAILED, 'invalid token response');
    }
    if (typeof tokens?.id_token !== 'string' || tokens.id_token === '') {
      throw new ModuleError(errors.OAUTH_PROVIDER_AUTH_FAILED, 'no id_token returned');
    }
    return {
      idToken: tokens.id_token,
      ...(typeof tokens.access_token === 'string'
        ? { accessToken: tokens.access_token }
        : {}),
    };
  }

  /** The userinfo claims, or null when the endpoint fails (the id_token stays valid). */
  async fetchUserinfo(
    discovery: DiscoveryDocument,
    accessToken: string,
  ): Promise<Record<string, unknown> | null> {
    if (!discovery.userinfo_endpoint) return null;
    try {
      const response = await this.http(discovery.userinfo_endpoint, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (response.status !== 200) return null;
      const body = parseJson(response);
      return body !== null && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
}
