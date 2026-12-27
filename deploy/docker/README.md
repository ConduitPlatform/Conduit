# Running Conduit on Docker Compose

We offer 2 methods of running Conduit, either in microservices mode or standalone.

The standalone version is a monolithic version of Conduit, that can be easier to work with, while the microservices
version is more flexible and scalable.

The standalone version is using pm2 to spin up the services in a single container. While the microservices version is
using Docker Compose to spin up the services in separate containers.

The compose files are meant for local development and evaluation; use Kubernetes in production.

## Setup

1. `git clone https://github.com/ConduitPlatform/Conduit.git`
2. `cd Conduit/docker`
3. `./setup-env.sh`, or `./setup-env.sh --postgres` to use PostgreSQL instead of MongoDB (microservices only)
4. Start one of the two versions:
   - Microservices: `docker compose up -d`
   - Standalone: `docker compose -f docker-compose.standalone.yml up -d`
5. Read the password of the `admin` user with `docker logs conduit | grep Password:`. It is random, printed once on the
   first start and not written to the application log. You will be asked to change it on first login.
6. Open the admin panel at [http://localhost:8080](http://localhost:8080). The client API (router) is available at
   [http://localhost:3000](http://localhost:3000).

`setup-env.sh` creates `docker/.env` from `.env.example` and generates the secrets that have no defaults:
`CORE_MASTER_KEY`, `GRPC_KEY`, `DB_PASS` and `REDIS_PASSWORD`. It keeps the values that are already set, so it is safe
to run again. Without it, compose stops and names the missing variable. Keep `.env` private; it is ignored by git.
To write the file yourself, generate the keys with `openssl rand -hex 32` and the passwords with
`openssl rand -hex 24` (`DB_PASS` must be URL-safe, since it is embedded in the connection URI).

- The images must match the compose files. When `setup-env.sh` creates `.env`, it sets `IMAGE_TAG` to the version of the
  checkout and, for a prerelease, `UI_IMAGE_TAG` to the admin panel released with it. For a stable version,
  `UI_IMAGE_TAG` stays `latest`, the last stable admin panel. An existing `.env` keeps its tags, so update them yourself.
- All ports are set in `.env`. Module gRPC ports are not published to the host. Redis, the database, Prometheus and
  Loki are published on `127.0.0.1` only.
- The admin panel only keeps you signed in on `http://localhost` or over HTTPS, because its session cookie is
  `Secure`. To open it from another machine, use an SSH tunnel or a TLS proxy.
- `COMPOSE_PROFILES` in `.env` selects the database (`mongodb` or `postgres`). `--profile` replaces it, so pass both
  profiles to add the embeddings module: `docker compose --profile mongodb --profile embeddings up`.
  Embeddings stays omitted until you pass `--profile embeddings` **and** set a
  non-empty `GRPC_KEY`. Its image has the same `IMAGE_TAG` as the others. Helm workload
  `install.embeddings.enabled` is separate from module convict `enabled`. See the [embeddings rollout runbook](../embeddings.md).
- Local storage keeps files in the `storage` volume and serves them on port 3100 (`STORAGE_HTTP_PORT`). If clients do
  not reach that port as `http://localhost:3100`, set `local.httpBaseUrl` in the storage settings.

## Upgrading from 0.16

What changes:

- The database images moved from MongoDB 4.4 to 8.0 and from PostgreSQL 14 to 18. They do not start on the old
  volumes, so the data is moved with a dump.
- `CORE_MASTER_KEY`, `GRPC_KEY`, `DB_PASS` and `REDIS_PASSWORD` are required. The old default master key is refused.
  Update the clients of the admin API that send it.
- The `communications` module replaces `email`, `sms` and `push-notifications` and takes over their settings on its
  first start. The `forms` module is gone. The profiles of 0.16 other than the database do not exist anymore: chat,
  storage and communications always run.
- An `admin` user that still has the password `admin` gets a random one. Read it with
  `docker logs conduit | grep Password:`.
- Loki is published on port 3101, because local storage uses 3100.

Try the steps on a copy first. The data volumes of 0.16 are kept until you remove them. In the `docker` folder, with
0.16 running and no client writing to it (add `-p <name>` to the compose commands if you use another project name):

1. Write down the settings of the modules (`GET /config/<module>` of the admin API). 0.16 can have some that only Redis
   knows, and Redis is not moved. Compare them after the upgrade.

   Then stop the database module, so that nothing changes meanwhile, and dump the database. Check that the file is not
   empty.

   ```sh
   docker stop conduit-database
   # MongoDB
   docker exec conduit-mongo sh -c 'mongodump --archive --gzip -u "$MONGO_INITDB_ROOT_USERNAME" \
     -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db conduit' > ~/conduit.archive.gz
   # PostgreSQL
   docker exec conduit-postgres sh -c 'pg_dump -U "$POSTGRES_USER" conduit' > ~/conduit.sql
   ```

   With PostgreSQL this dump is the only copy that is easy to get back: 0.16 kept the data in an anonymous volume.
   If the storage module kept files in its container, copy them out too:
   `docker cp conduit-storage:/var/tmp ~/conduit-files`.

2. Stop 0.16 with `docker compose --profile "*" down`, without `-v`.
3. Keep your `.env`, which 0.16 tracked in git, and check out 0.17. `<version>` is the release you upgrade to, for
   example `0.17.0-alpha.15`.

   ```sh
   cp .env ~/conduit.env && git checkout -- .env
   git fetch --tags && git checkout v<version>
   cp ~/conduit.env .env && chmod 600 .env
   ```

4. In `.env`, set `IMAGE_TAG` to `<version>` (without a `v`), `UI_IMAGE_TAG` to a 0.17 version (with a `v`), and
   `COMPOSE_PROJECT_NAME` to a new name such as `conduit-017`, so that new volumes are used. Then run
   `./setup-env.sh`, which adds what is missing.

   0.16 came with the database password `pass`. To replace it, set `DB_PASS=""` before you run the script, which then
   generates one, and remove `DB_CONN_URI`. PostgreSQL needs that line again afterwards, with the new password:
   `DB_CONN_URI="postgres://<DB_USER>:<DB_PASS>@conduit-postgres:5432/conduit"`.

5. Start the database and restore the dump.

   ```sh
   # MongoDB
   docker compose up -d --wait mongodb && docker compose up mongo-init-replica
   docker exec -i conduit-mongo sh -c 'mongorestore --archive --gzip -u "$MONGO_INITDB_ROOT_USERNAME" \
     -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin' < ~/conduit.archive.gz
   # PostgreSQL
   docker compose up -d --wait postgres
   docker exec -i conduit-postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" conduit' < ~/conduit.sql
   ```

   If you copied files out of the storage module, put them back. The storage module of 0.16 ran as root, and the one
   of 0.17 runs as `node`: without the last command it can read the files, but not add, change or delete any.

   ```sh
   docker compose create storage && docker compose cp ~/conduit-files/. storage:/var/tmp
   docker compose run --rm --no-deps -u root --entrypoint chown storage -R node:node /var/tmp
   ```

6. Start the rest with `docker compose up -d`, and check your data before you remove the old volumes.

If you deployed 0.16 with the CLI, do step 1, remove the deployment with `conduit deploy rm` without wiping its data,
clone the repository at `v<version>`, run `./setup-env.sh` (`--postgres` for PostgreSQL) in its `docker` folder, set
`COMPOSE_PROJECT_NAME` in `.env` to a new name, and go on with step 5. Do not run `conduit deploy update` with version
0.0.15 or older of the CLI: it removes the 0.16 deployment before it fails. To bring 0.16 back, update the CLI and run
`conduit deploy setup --target <your 0.16 version>`, with `--config` for PostgreSQL. MongoDB still has its data then.
The data of PostgreSQL is in an anonymous volume that is not attached anymore, so restore it from a dump.

Redis, Prometheus and Loki start empty in the new project. Redis only holds cache and coordination state.

## Upgrading from an earlier alpha of 0.17

**From 0.17.0-alpha.13 or older, with a database of the compose file:** those versions ran MongoDB 4.4 or PostgreSQL 14,
and the databases of this one do not start on their volumes. Follow "Upgrading from 0.16" instead, which moves the data
with a dump. The container names are the same.

From 0.17.0-alpha.14, or with a database outside the compose file, the data stays where it is. But up to
0.17.0-alpha.14 the files of local storage were in the container of the storage module and are lost when it is
replaced. Copy them out first. In the `docker` folder:

1. Stop the router with `docker stop conduit-router` (`docker stop conduit` for standalone), and do not use the admin
   panel until the end: what is written after the copies is missing in them. Back up the database with the dump
   commands of step 1 in "Upgrading from 0.16". If storage uses the `local` provider, copy the files:
   `docker cp conduit-storage:/var/tmp ~/conduit-files` (`docker cp conduit:/var/tmp ~/conduit-files` for standalone).
2. Keep your `.env`, which was tracked in git: `git checkout` refuses to replace it. Then check out the new version.

   ```sh
   cp .env ~/conduit.env && git checkout -- .env
   git fetch --tags && git checkout v<version>
   cp ~/conduit.env .env && chmod 600 .env
   ```

3. In `.env`, set `IMAGE_TAG` to `<version>` (without a `v`) and `UI_IMAGE_TAG` to `v<version>`. Then run
   `./setup-env.sh`, which adds what is missing and moves Loki from port 3100, now used by local storage, to 3101.
4. If you copied files, put them into the new volume. For standalone, use `docker compose -f docker-compose.standalone.yml`
   and the service `conduit` instead of `storage`.

   ```sh
   docker compose create storage && docker compose cp ~/conduit-files/. storage:/var/tmp
   docker compose run --rm --no-deps -u root --entrypoint chown storage -R node:node /var/tmp
   ```

5. Start everything, which starts the router again, and check that your files can be read.

   ```sh
   docker compose up -d
   # standalone instead
   docker compose -f docker-compose.standalone.yml up -d
   # with embeddings instead, otherwise its old container stays: needs a non-empty GRPC_KEY in .env,
   # and `postgres` instead of `mongodb` if you use that
   docker compose --profile mongodb --profile embeddings up -d
   ```

## Loki

Loki has no authentication and must stay on the internal network or `127.0.0.1`.

## Client IP behind proxies

The router derives the client IP for rate limiting automatically. Forwarded headers are trusted only when the
connecting peer is a known proxy: loopback, private, CGNAT and link-local addresses (Traefik, nginx, ingress
controllers) and Cloudflare. `X-Forwarded-For` is read from the right, skipping known proxies, so spoofed entries
are ignored; behind Cloudflare, `CF-Connecting-IP` is used. These setups need no configuration. Otherwise, uncomment
the options in the router environment of `docker-compose.yml` (or the `conduit` service of the standalone file):

- `TRUSTED_PROXY_CIDRS`: comma-separated CIDRs or IPs of proxies and load balancers on public addresses.
- `TRUSTED_PROXY_HOPS`: forces fixed-hop mode with this number of proxies in front (`0` = socket address only).
- `TRUSTED_PROXY_DEFAULTS=false`: trust only `TRUSTED_PROXY_CIDRS`, e.g. when untrusted clients share the private
  network with the router.
- `TRUSTED_IP_HEADER`: header (`cf-connecting-ip`, `x-real-ip`, `x-original-forwarded-for`) to read when the peer is
  a trusted proxy; set it only if that proxy overwrites the header.

## Container user and storage volumes

Service images run as the unprivileged `node` user (uid/gid 1000). A custom storage `local` path mounted as a
volume must be writable by `1000:1000`; existing root-owned volumes need a one-time `chown -R 1000:1000 <path>`
(for a named volume, run it from a short-lived container).

## Functions module

Writing functions is equivalent to code execution on the functions host (they run in a Node `vm` context, which is
not a security boundary). Restrict function editing to trusted superadmins.
