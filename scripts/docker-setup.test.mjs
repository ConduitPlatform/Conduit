// The documented Docker setup: ./setup-env.sh, then docker compose up. Needs Docker Compose, no daemon.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repo = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const env = { PATH: process.env.PATH, HOME: process.env.HOME };
const FILES = ['docker-compose.yml', 'docker-compose.standalone.yml'];
const SECRETS = ['CORE_MASTER_KEY', 'GRPC_KEY', 'DB_PASS', 'REDIS_PASSWORD'];

function checkout() {
  const dir = mkdtempSync(join(tmpdir(), 'conduit-docker-'));
  cpSync(join(repo, 'package.json'), join(dir, 'package.json'));
  mkdirSync(join(dir, 'docker'));
  for (const file of [...FILES, '.env.example', 'setup-env.sh']) {
    cpSync(join(repo, 'docker', file), join(dir, 'docker', file));
  }
  return join(dir, 'docker');
}

const setup = (cwd, ...args) =>
  execFileSync('./setup-env.sh', args, { cwd, env, encoding: 'utf8' });

function render(cwd, file) {
  const args = ['compose', '-f', file, 'config', '--format', 'json'];
  const res = spawnSync('docker', args, { cwd, env, encoding: 'utf8' });
  return { ...res, services: res.status === 0 && JSON.parse(res.stdout).services };
}

function readEnv(cwd) {
  const lines = readFileSync(join(cwd, '.env'), 'utf8').split('\n');
  return Object.fromEntries(
    lines
      .filter(line => /^\w+=/.test(line))
      .map(line => [
        line.slice(0, line.indexOf('=')),
        line.slice(line.indexOf('=') + 1).replace(/^"|"$/g, ''),
      ]),
  );
}

for (const file of FILES) {
  test(`${file} refuses to start without .env and names the script`, () => {
    const cwd = checkout();
    const { status, stderr } = render(cwd, file);
    assert.notEqual(status, 0);
    // Compose names any one of the missing variables, not always the same
    assert.match(stderr, /[A-Z_]+ is missing a value: run \.\/setup-env\.sh first/);
    const text = readFileSync(join(cwd, file), 'utf8');
    const required = [...text.matchAll(/\$\{([A-Z_]+):\?([^}]*)\}/g)];
    const names = new Set(required.map(([, name]) => name));
    assert.deepEqual(
      SECRETS.filter(name => !names.has(name)),
      [],
    );
    for (const [, name, message] of required) {
      assert.match(message, /^run \.\/setup-env\.sh first/, name);
    }
  });

  test(`${file} is complete after setup-env.sh`, () => {
    const cwd = checkout();
    setup(cwd);
    const { status, stderr, services } = render(cwd, file);
    assert.equal(status, 0, stderr);
    assert.ok(services.mongodb, 'a database container is part of a plain "up"');
    // "up" waits for it, without an end if it restarts after a failure
    assert.equal(services['mongo-init-replica'].restart, 'no');
    const core = services.core ?? services.conduit;
    assert.ok(core.image.endsWith(`:${version}`), core.image);
    assert.equal(services.ui.environment.API_BASE_URL, 'http://conduit:3030');
    assert.equal(services.ui.environment.PORT, String(services.ui.ports[0].target));

    // local storage signs URLs for http://localhost:3100 and keeps files in /var/tmp
    const storage = services.storage ?? core;
    assert.ok(storage.ports.some(p => p.published === '3100' && p.target === 3100));
    assert.ok(storage.volumes.some(v => v.type === 'volume' && v.target === '/var/tmp'));
    const published = Object.values(services).flatMap(s => s.ports ?? []);
    assert.equal(new Set(published.map(p => p.published)).size, published.length);
  });

  test(`${file} keeps the container ports when the published ports change`, () => {
    const cwd = checkout();
    setup(cwd);
    const path = join(cwd, '.env');
    const changed = readFileSync(path, 'utf8')
      .replace('ADMIN_HTTP_PORT="3030"', 'ADMIN_HTTP_PORT="4030"')
      .replace('CLIENT_HTTP_PORT="3000"', 'CLIENT_HTTP_PORT="4000"');
    writeFileSync(path, `${changed}REDIS_PORT="7379"\n`);
    const { services } = render(cwd, file);
    const core = services.core ?? services.conduit;
    assert.ok(core.ports.some(p => p.published === '4030' && p.target === 3030));
    assert.equal(core.environment.ADMIN_HTTP_PORT, '3030');
    assert.equal(core.environment.REDIS_PORT, '6379');
    assert.equal(core.environment.__DEFAULT_HOST_URL, 'http://localhost:4030');
    if (services.router) {
      assert.equal(services.router.environment.CLIENT_HTTP_PORT, '3000');
    }
  });
}

test('setup-env.sh generates different secrets each time and keeps them private', () => {
  const [first, second] = [checkout(), checkout()];
  [first, second].forEach(cwd => setup(cwd));
  const [a, b] = [readEnv(first), readEnv(second)];
  for (const key of SECRETS) {
    assert.match(a[key], /^[0-9a-f]{48,64}$/, key);
    assert.notEqual(a[key], b[key], key);
  }
  assert.equal(new Set(SECRETS.map(key => a[key])).size, SECRETS.length);
  assert.equal(statSync(join(first, '.env')).mode & 0o777, 0o600);
});

for (const [release, uiTag] of [
  ['1.2.0-alpha.3', 'v1.2.0-alpha.3'],
  ['1.2.0', 'latest'],
]) {
  test(`setup-env.sh selects the admin panel ${uiTag} for ${release}`, () => {
    const cwd = checkout();
    const path = join(cwd, '..', 'package.json');
    const pkg = readFileSync(path, 'utf8');
    writeFileSync(
      path,
      pkg.replace(`"version": "${version}"`, `"version": "${release}"`),
    );
    setup(cwd);
    const { services } = render(cwd, 'docker-compose.yml');
    assert.ok(services.core.image.endsWith(`/conduit:${release}`), services.core.image);
    assert.ok(services.ui.image.endsWith(`/conduit-ui:${uiTag}`), services.ui.image);
  });
}

test('setup-env.sh changes nothing on a second run', () => {
  const cwd = checkout();
  setup(cwd);
  const before = readFileSync(join(cwd, '.env'), 'utf8');
  setup(cwd);
  assert.equal(readFileSync(join(cwd, '.env'), 'utf8'), before);
});

test('setup-env.sh completes the .env of a 0.16 checkout', () => {
  const cwd = checkout();
  writeFileSync(
    join(cwd, '.env'),
    'IMAGE_TAG="v0.16.35"\nDB_USER="conduit"\nDB_PASS="pass"\nCORE_MASTER_KEY="M4ST3RK3Y"\nGRPC_KEY=""\nLOKI_PORT="3100"\n',
  );
  const first = spawnSync('./setup-env.sh', { cwd, env, encoding: 'utf8' });
  assert.match(first.stderr, /Follow 'Upgrading from 0\.16'/);
  const values = readEnv(cwd);
  assert.equal(values.IMAGE_TAG, 'v0.16.35');
  assert.equal(values.DB_PASS, 'pass');
  assert.equal(values.LOKI_PORT, '3101');
  assert.equal(values.COMPOSE_PROFILES, 'mongodb');
  for (const key of ['CORE_MASTER_KEY', 'GRPC_KEY', 'REDIS_PASSWORD']) {
    assert.match(values[key], /^[0-9a-f]{48,64}$/, key);
  }
});

test('init-replica.sh gives up on a database that does not get ready', () => {
  const bin = mkdtempSync(join(tmpdir(), 'conduit-bin-'));
  writeFileSync(join(bin, 'mongosh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const res = spawnSync('bash', [join(repo, 'docker/mongo/init-replica.sh')], {
    env: {
      PATH: `${bin}:${env.PATH}`,
      MONGO_INITDB_ROOT_USERNAME: 'conduit',
      MONGO_INITDB_ROOT_PASSWORD: 'pass',
      MONGO_INIT_TIMEOUT: '1',
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(res.status, 1, `ended with ${res.signal ?? res.status}`);
  assert.match(res.stderr, /docker logs conduit-mongo/);
});

test('git ignores .env and what an interrupted setup-env.sh leaves behind', () => {
  const ignored = file =>
    spawnSync('git', ['check-ignore', '-q', '--no-index', file], { cwd: repo }).status ===
    0;
  assert.ok(ignored('docker/.env'));
  assert.ok(ignored('docker/.env.aB12cD'));
  assert.ok(!ignored('docker/.env.example'));
});

test('setup-env.sh --postgres selects PostgreSQL', () => {
  const cwd = checkout();
  setup(cwd, '--postgres');
  const { DB_PASS } = readEnv(cwd);
  const { services } = render(cwd, 'docker-compose.yml');
  assert.ok(services.postgres && !services.mongodb);
  assert.equal(services.database.environment.DB_TYPE, 'postgres');
  assert.equal(
    services.database.environment.DB_CONN_URI,
    `postgres://conduit:${DB_PASS}@conduit-postgres:5432/conduit`,
  );
  // "up --wait postgres" must not return while initdb runs, whose server only has a socket
  assert.match(services.postgres.healthcheck?.test.join(' ') ?? '', /-h 127\.0\.0\.1/);
});
