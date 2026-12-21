# OAuth end-to-end test

Two real Conduit stacks (core, database, router, authentication, authorization) run from source: A (admin 3030, client 3000) is the OpenID provider, B (admin 4030, client 4000) logs users in through A. One mongo container (replica set) and two local redis instances back them.

```
pnpm exec turbo run build --filter=@conduitplatform/core... --filter=@conduitplatform/database... --filter=@conduitplatform/router... --filter=@conduitplatform/authentication... --filter=@conduitplatform/authorization...
scripts/oauth-e2e/start.sh                       # needs docker, redis-server; logs in /tmp/oauth-e2e
(cd scripts/oauth-e2e && npm install && node e2e.mjs)
scripts/oauth-e2e/stop.sh
```

The OAuth login routes are rate limited per IP (60 requests per 15 minutes on the request routes), so restart the stacks (`stop.sh`, `start.sh`) between runs. A stub login app on port 5001 stands in for the operator's login page, and the relying party is `openid-client`.

`start.sh` generates throwaway master key, gRPC key and admin passwords for each run and writes them to `/tmp/oauth-e2e/credentials.json`, where the scripts read them; nothing secret is committed.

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

Against a realm issuer (`<hostUrl>/hook/authentication/oidc/<slug>`) pass `--realm[=slug]` (default slug `conformance`) to the setup script; it enables teams and realms, creates a team and promotes it to a realm with its own OAuth server (loginUrl = the login stub), creates the user as a realm member (the stub signs in with the realm) and creates the clients through `/authentication/realms/:teamId/oauth-clients`. The suite config then points at the realm discovery URL. The test plan commands are the same.

```
node conformance-setup.mjs --realm
```

The conformance clients are created with `requirePkce: false` (confidential clients may opt out of PKCE), so the Basic plan runs without patching the provider.

Known results (same for the global and the realm issuer):

- Config plan (realm): 1 of 1 passed, no warnings.
- Basic plan, global issuer: 20 passed, 5 warnings, 4 skipped (address/phone/all scopes, unsigned request objects), 2 failed, 2 review, 2 waiting for a screenshot. `oidcc-ensure-request-with-valid-pkce-succeeds` and the other PKCE tests pass.
- Basic plan, realm issuer: the same outcome, plus one extra warning in `oidcc-server`: the id_token carries the realm-specific `membership` claim (`home` or `guest`), which the suite did not request. It is a documented claim, advertised in `claims_supported`.
- Failed by design: `oidcc-prompt-none-logged-in` and `oidcc-id-token-hint` get `login_required` for `prompt=none` because v1 has no provider session.
- Warnings by design: no `name`/profile claims on the test user, no `acr` claim for `acr_values`, `email` in the id_token with `scope=email`.
- `oidcc-prompt-login` and `oidcc-max-age-1` finish their checks but wait for a screenshot of a second login page; the two redirect_uri tests wait for review.
