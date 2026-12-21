import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// written by start.sh for this run
const credentials = JSON.parse(
  readFileSync(
    join(process.env.OAUTH_E2E_DIR ?? '/tmp/oauth-e2e', 'credentials.json'),
    'utf8',
  ),
);
export const MASTER_KEY = credentials.masterKey;
const INITIAL_PASSWORD = credentials.initialAdminPassword;
const NEW_PASSWORD = credentials.adminPassword;

/** A random password that meets the default password policy. */
export function testPassword() {
  return `Aa1!${randomBytes(9).toString('base64url')}`;
}

export const stacks = {
  a: { admin: 'http://localhost:3030', client: 'http://localhost:3000' },
  b: { admin: 'http://localhost:4030', client: 'http://localhost:4000' },
};

export async function http(
  url,
  { method = 'GET', headers = {}, json, form, redirect = 'manual' } = {},
) {
  const init = { method, headers: { ...headers }, redirect };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers['content-type'] = 'application/json';
  } else if (form) {
    init.body = new URLSearchParams(form).toString();
    init.headers['content-type'] = 'application/x-www-form-urlencoded';
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, body };
}

export async function adminLogin(stack) {
  const post = (path, method, json, token) =>
    http(stack.admin + path, {
      method,
      json,
      headers: {
        masterkey: MASTER_KEY,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });
  let res = await post('/login', 'POST', { username: 'admin', password: NEW_PASSWORD });
  if (res.status !== 200) {
    res = await post('/login', 'POST', { username: 'admin', password: INITIAL_PASSWORD });
    if (res.status !== 200)
      throw new Error(`admin login failed: ${res.status} ${JSON.stringify(res.body)}`);
    if (res.body.passwordChangeRequired) {
      res = await post(
        '/change-password',
        'PUT',
        { oldPassword: INITIAL_PASSWORD, newPassword: NEW_PASSWORD },
        res.body.token,
      );
      if (res.status !== 200)
        throw new Error(`admin password change failed: ${JSON.stringify(res.body)}`);
    }
  }
  const token = res.body.token;
  return (method, path, json) =>
    http(stack.admin + path, {
      method,
      json,
      headers: { masterkey: MASTER_KEY, authorization: `Bearer ${token}` },
    });
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Polls until fn returns a truthy value (routes are registered a few seconds after config changes). */
export async function eventually(fn, what, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(500);
  }
  throw new Error(
    `timed out waiting for ${what}: ${last?.message ?? JSON.stringify(last)}`,
  );
}

/** A tiny browser: follows redirects by hand and keeps cookies the way a browser would (host + path). */
export class Browser {
  jar = [];

  cookieHeader(url) {
    const u = new URL(url);
    return this.jar
      .filter(c => c.host === u.hostname && u.pathname.startsWith(c.path))
      .map(c => `${c.name}=${c.value}`)
      .join('; ');
  }

  store(url, res) {
    const u = new URL(url);
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = line.split(';').map(s => s.trim());
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      let path = '/';
      let expired = value === '';
      for (const a of attrs) {
        const [k, v] = a.split('=');
        if (k.toLowerCase() === 'path') path = v;
        if (k.toLowerCase() === 'max-age' && Number(v) <= 0) expired = true;
      }
      this.jar = this.jar.filter(
        c => !(c.host === u.hostname && c.name === name && c.path === path),
      );
      if (!expired) this.jar.push({ host: u.hostname, name, value, path });
    }
  }

  /** Follows redirects until `stopAt` (a URL prefix, not fetched) or a non-redirect response. */
  async follow(startUrl, stopAt) {
    let url = startUrl;
    const hops = [];
    for (let i = 0; i < 15; i++) {
      if (stopAt && url.startsWith(stopAt)) return { stoppedAt: url, hops };
      const res = await fetch(url, {
        redirect: 'manual',
        headers: { cookie: this.cookieHeader(url) },
      });
      this.store(url, res);
      const text = await res.text();
      hops.push({ url, status: res.status });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        url = new URL(location, url).toString();
        continue;
      }
      let body = text;
      try {
        body = JSON.parse(text);
      } catch {}
      return { final: { url, status: res.status, body }, hops };
    }
    throw new Error(`too many redirects from ${startUrl}`);
  }
}

/**
 * Stand-in for the operator's login app. Signs the configured user in through the provider
 * stack's client API, reads the OAuth request, completes it and redirects the browser on.
 * Whatever happens is recorded in `outcome` for the test to assert.
 */
export async function startLoginStub(port, providerClientUrl) {
  const { createServer } = await import('node:http');
  const sessions = new Map();
  const stub = {
    readDetails: false,
    freshLoginForReauth: false,
    consent: 'granted',
    creds: null,
    outcome: null,
    server: null,
    url: `http://localhost:${port}/login`,
  };
  stub.server = createServer(async (req, res) => {
    const u = new URL(req.url, stub.url);
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    try {
      const id = u.searchParams.get('oauth_request');
      const { email, password, realm } = stub.creds ?? {};
      if (!id || !email) return reply(400, { error: 'stub not armed' });
      // one sign-in per user: the login routes are rate limited to 30 per 15 minutes
      const key = `${realm ?? ''}:${email}`;
      const signIn = async () => {
        const res = await http(`${providerClientUrl}/authentication/local`, {
          method: 'POST',
          json: { email, password, ...(realm ? { realm } : {}) },
        });
        if (res.status === 200) sessions.set(key, Object.assign(res, { at: Date.now() }));
        return res;
      };
      const failLogin = res => {
        stub.outcome = {
          ok: false,
          stage: 'login',
          status: res.status,
          code: res.body?.conduitCode,
        };
        return reply(401, stub.outcome);
      };
      let login = sessions.get(key) ?? (await signIn());
      if (login.status !== 200) {
        return failLogin(login);
      }
      let auth = { authorization: `Bearer ${login.body.accessToken}` };
      // the request routes are rate limited too (60 per 15 minutes): only read the details when asked
      let details = { status: 200, body: null };
      if (stub.readDetails || stub.freshLoginForReauth) {
        details = await http(`${providerClientUrl}/authentication/oauth/requests/${id}`, {
          headers: auth,
        });
        if (details.status !== 200) {
          stub.outcome = {
            ok: false,
            stage: 'request',
            status: details.status,
            code: details.body?.conduitCode,
          };
          return reply(403, stub.outcome);
        }
      }
      const complete = () =>
        http(`${providerClientUrl}/authentication/oauth/requests/${id}/complete`, {
          method: 'POST',
          headers: auth,
          json: { consent: stub.consent ?? 'granted' },
        });
      const reauth =
        stub.freshLoginForReauth &&
        (details.body?.prompt?.includes('login') ||
          (details.body?.maxAge != null &&
            Date.now() - (login.at ?? 0) > details.body.maxAge * 1000));
      if (reauth) {
        // prompt=login and max_age need a sign-in newer than the cached one
        sessions.delete(key);
        login = await signIn();
        if (login.status !== 200) {
          return failLogin(login);
        }
        auth = { authorization: `Bearer ${login.body.accessToken}` };
      }
      const done = await complete();
      if (done.status !== 200) {
        stub.outcome = {
          ok: false,
          stage: 'complete',
          status: done.status,
          code: done.body?.conduitCode,
        };
        return reply(403, stub.outcome);
      }
      stub.outcome = {
        ok: true,
        details: details.body,
        accessToken: login.body.accessToken,
      };
      res.writeHead(302, { location: done.body.redirectUrl });
      res.end();
    } catch (e) {
      stub.outcome = { ok: false, stage: 'stub', error: String(e) };
      reply(500, stub.outcome);
    }
  });
  await new Promise(r => stub.server.listen(port, '127.0.0.1', r));
  return stub;
}
