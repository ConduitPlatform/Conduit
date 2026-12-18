# OAuth end-to-end test

Two real Conduit stacks (core, database, router, authentication, authorization) run from source: A (admin 3030, client 3000) is the OpenID provider, B (admin 4030, client 4000) logs users in through A. One mongo container (replica set) and two local redis instances back them.

```
pnpm exec turbo run build --filter=@conduitplatform/core... --filter=@conduitplatform/database... --filter=@conduitplatform/router... --filter=@conduitplatform/authentication... --filter=@conduitplatform/authorization...
scripts/oauth-e2e/start.sh                       # needs docker, redis-server; logs in /tmp/oauth-e2e
(cd scripts/oauth-e2e && npm install && node e2e.mjs)
scripts/oauth-e2e/stop.sh
```

The OAuth login routes are rate limited per IP (60 requests per 15 minutes on the request routes), so restart the stacks (`stop.sh`, `start.sh`) between runs. A stub login app on port 5001 stands in for the operator's login page, and the relying party is `openid-client`.

## OpenID conformance suite

`conformance-setup.mjs` prepares stack A for the OpenID Foundation conformance suite (OP tests): it sets the router `hostUrl` to an https address, enables the global OAuth server, creates a test user and three clients (two `client_secret_basic`, one `client_secret_post`) with the suite's callback registered, starts the login stub (it signs the user in again when the request has `prompt=login` or an expired `max_age`) and writes `/tmp/oauth-e2e/conformance-config.json`.

The suite refuses plain http, so put a TLS proxy in front of the suite (default `https://localhost:8443`) and in front of stack A's client port (`https://localhost:3443`), build the suite (`mvn package -DskipTests`) and run it with `--fintechlabs.base_url=https://localhost:8443`. Then:

```
node conformance-setup.mjs
CONFORMANCE_DEV_MODE=1 CONFORMANCE_SERVER=https://localhost:8443/ python3 scripts/run-test-plan.py \
  --export-dir out "oidcc-config-certification-test-plan" /tmp/oauth-e2e/conformance-config.json
CONFORMANCE_DEV_MODE=1 CONFORMANCE_SERVER=https://localhost:8443/ python3 scripts/run-test-plan.py \
  --export-dir out "oidcc-basic-certification-test-plan[server_metadata=discovery][client_registration=static_client]" /tmp/oauth-e2e/conformance-config.json
```

Known results: the Basic plan needs an OP that accepts requests without PKCE, which Conduit does not (PKCE is mandatory), and `prompt=none` with an existing session, which v1 does not support (there is no provider session). `oidcc-prompt-login` and `oidcc-max-age-1` finish their checks but wait for a screenshot of a second login page.
