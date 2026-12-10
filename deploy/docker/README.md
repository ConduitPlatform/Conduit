# Running Conduit on Docker Compose

We offer 2 methods of running Conduit, either in microservices mode or standalone.

The standalone version is a monolithic version of Conduit, that can be easier to work with, while the microservices
version is more flexible and scalable.

The standalone version is using pm2 to spin up the services in a single container. While the microservices version is
using docker-compose to spin up the services in separate containers.

Both versions require `CORE_MASTER_KEY` and `GRPC_KEY` to be set in `docker/.env` (or exported) before starting.
Generate each one with `openssl rand -hex 32`. `GRPC_KEY` is needed in every environment for modules to identify
themselves to core; startup is refused without it when `NODE_ENV=production` (the default in the images).
On first start, core creates an `admin` user with a random password that is printed once to its container logs
(`docker logs conduit`, and Loki when it is deployed); you will be asked to change it on first login.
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
