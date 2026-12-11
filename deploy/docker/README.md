# Running Conduit on Docker Compose

We offer 2 methods of running Conduit, either in microservices mode or standalone.

The standalone version is a monolithic version of Conduit, that can be easier to work with, while the microservices
version is more flexible and scalable.

The standalone version is using pm2 to spin up the services in a single container. While the microservices version is
using docker-compose to spin up the services in separate containers.

The compose files are meant for local development and evaluation; use Kubernetes in production.

Both versions require `DB_USER`, `DB_PASS` and `REDIS_PASSWORD` (no defaults). Generate the passwords with
`openssl rand -hex 24` and keep `DB_PASS` URL-safe, since it is embedded in the connection URI. `DB_CONN_URI` is built
from them for MongoDB; for PostgreSQL set `DB_TYPE=postgres` and `DB_CONN_URI` in `.env`. The MongoDB replica set
keyfile is generated on first start into the `mongo-keyfile` volume.

Both versions also require `CORE_MASTER_KEY` and `GRPC_KEY` to be set in `docker/.env` (or exported) before starting.
Generate each one with `openssl rand -hex 32`. `GRPC_KEY` is needed in every environment for modules to identify
themselves to core; startup is refused without it when `NODE_ENV=production` (the default in the images).
On first start, core creates an `admin` user with a random password that is printed once to its container stdout
(`docker logs conduit`) and not to the application log; you will be asked to change it on first login.
Module gRPC ports are internal to the compose network and are not published to the host. Redis, the database,
Prometheus and Loki are published on `127.0.0.1` only.

## Standalone

To run the standalone version:

1. `git clone https://github.com/ConduitPlatform/Conduit.git`
2. `cd Conduit/docker`
3. `docker-compose -f docker-compose.standalone.yml up` or `docker-compose -f docker-compose.standalone.yml up -d` to
   run in detached mode.
4. Open the admin panel in your browser at [http://localhost:8080](http://localhost:8080)

## Microservices

To run the microservices version:

1. `git clone
2. `cd Conduit/docker`
3. `docker-compose up` or `docker-compose up -d` to run in detached mode.

- Open the admin panel in your browser at [http://localhost:8080](http://localhost:8080)
- The client API (router) is available at [http://localhost:3000](http://localhost:3000)
- You can inject `--profile {profile_name}` command on compose to configure more services
  (`mongodb` / `postgres` for the database engine, `embeddings` for the embeddings module).
  Embeddings stays omitted until you pass `--profile embeddings` **and** export a
  non-empty `GRPC_KEY`. The embeddings image is not published until a compatible
  release tag exists. Helm workload `install.embeddings.enabled` is separate from
  module convict `enabled`. See the [embeddings rollout runbook](../embeddings.md).

## Image versions and upgrading existing local volumes

Images are pinned by tag and digest: MongoDB 8.0, Redis 8.12, PostgreSQL 18, Prometheus 3.16 and Loki 3.7.
Volumes created with the previous images (MongoDB 4.4, PostgreSQL 14, Loki 2.x) are not compatible. To discard
the data, run `docker compose down -v` and start again. To keep it:

- MongoDB: upgrade stepwise (4.4 -> 5.0 -> 6.0 -> 7.0 -> 8.0), running
  `db.adminCommand({ setFeatureCompatibilityVersion: "<major>.0", confirm: true })` at each step, or
  `mongodump` from the old container and `mongorestore` into the new one. The `rs0` replica set is reused; copy the
  existing keyfile into the `mongo-keyfile` volume (or re-key the nodes).
- PostgreSQL: `pg_dumpall` from the old container and restore into a fresh volume. PostgreSQL 18 uses a versioned
  data subdirectory, so old volumes cannot be reused in place.
- Loki: the schema moved to TSDB/v13 and old chunks are not read. Remove the `loki` volume.
- Redis only holds cache and coordination state; start with an empty instance.
- Prometheus: the data directory is reusable (alertmanager API is now v2).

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
