// HTTP helpers shared by seed.mjs and verify.mjs.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';

const {
  ADMIN_URL = 'http://localhost:3030',
  CLIENT_URL = 'http://localhost:3000',
  SOCKET_URL = 'http://localhost:3001',
} = process.env;
const RUN = process.env.UPGRADE_E2E_DIR ?? '/tmp/upgrade-e2e';

export const load = file => JSON.parse(readFileSync(`${RUN}/${file}`, 'utf8'));
export const save = (file, data) =>
  writeFileSync(`${RUN}/${file}`, JSON.stringify(data, null, 2));
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Repeats a call until it returns something truthy; a call that throws has not. */
export async function until(what, call, ms = 90_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const value = await call();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    await sleep(1000);
  }
  throw new Error(`Timed out: ${what}${last ? `: ${last.message}` : ''}`);
}

async function request(url, method, body, headers, retries = 20) {
  const res = await fetch(url, {
    method,
    headers: {
      'cache-control': 'no-cache',
      ...(body && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  // routes are gone for a moment when a module registers them again
  if (res.status === 404 && text.includes(`Cannot ${method} /`) && retries > 0) {
    await sleep(1000);
    return request(url, method, body, headers, retries - 1);
  }
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

/** The body of a call that must succeed. */
export async function ok(call) {
  const { status, body } = await call;
  if (status !== 200) {
    throw new Error(`${status} ${JSON.stringify(body).slice(0, 500)}`);
  }
  return body;
}

export const adminLogin = (masterkey, username, password) =>
  request(`${ADMIN_URL}/login`, 'POST', { username, password }, { masterkey });

export async function adminApi(masterkey, username, password) {
  const { token } = await ok(adminLogin(masterkey, username, password));
  const headers = { masterkey, authorization: `Bearer ${token}` };
  return (method, path, body) => request(ADMIN_URL + path, method, body, headers);
}

/** Calls the client API as a user (or nobody), through a security client if there is one. */
export function clientApi(securityClient) {
  const app = securityClient && {
    clientid: securityClient.clientId,
    clientsecret: securityClient.clientSecret,
  };
  return (method, path, { token, body } = {}) =>
    request(CLIENT_URL + path, method, body, {
      ...app,
      ...(token && { authorization: `Bearer ${token}` }),
    });
}

/** Sends a chat message with the polling transport of Socket.IO, which needs no library. */
export async function sendMessage(securityClient, token, room, content) {
  const headers = {
    clientid: securityClient.clientId,
    clientsecret: securityClient.clientSecret,
    authorization: `Bearer ${token}`,
  };
  let url = `${SOCKET_URL}/realtime/?EIO=4&transport=polling`;
  const poll = async body => {
    const res = await fetch(url, { method: body ? 'POST' : 'GET', headers, body });
    const text = await res.text();
    if (!res.ok || text.startsWith('44')) throw new Error(`Chat: ${res.status} ${text}`);
    return text;
  };
  const { sid } = JSON.parse((await poll()).slice(1));
  url += `&sid=${sid}`;
  await poll('40/chat/,');
  await poll();
  await poll(
    `42/chat/,${JSON.stringify(['message', room, { contentType: 'text', content }])}`,
  );
  await sleep(1000);
}

/** Logs a user in, with the code of the authenticator app if the user has one. */
export async function logIn(api, { email, password, secret }) {
  const res = await api('POST', '/authentication/local', { body: { email, password } });
  if (res.status !== 200 || !secret) return res;
  return api('POST', '/authentication/twoFa/verify', {
    token: res.body.accessToken,
    body: { code: await totp(secret) },
  });
}

/** The code an authenticator app shows for a base32 secret. */
export async function totp(secret) {
  if (Date.now() % 30_000 > 27_000) await sleep(3000); // not one that is about to expire
  const bits = [...secret.replace(/=+$/, '')]
    .map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', key).update(counter).digest();
  const code = mac.readUInt32BE(mac[19] & 15) & 0x7fffffff;
  return String(code % 1e6).padStart(6, '0');
}
