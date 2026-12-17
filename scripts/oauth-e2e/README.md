# OAuth end-to-end test

Two real Conduit stacks (core, database, router, authentication, authorization) run from source: A (admin 3030, client 3000) is the OpenID provider, B (admin 4030, client 4000) logs users in through A. One mongo container (replica set) and two local redis instances back them.

```
pnpm exec turbo run build --filter=@conduitplatform/core... --filter=@conduitplatform/database... --filter=@conduitplatform/router... --filter=@conduitplatform/authentication... --filter=@conduitplatform/authorization...
scripts/oauth-e2e/start.sh                       # needs docker, redis-server; logs in /tmp/oauth-e2e
(cd scripts/oauth-e2e && npm install && node e2e.mjs)
scripts/oauth-e2e/stop.sh
```

The OAuth login routes are rate limited per IP (60 requests per 15 minutes on the request routes), so restart the stacks (`stop.sh`, `start.sh`) between runs. A stub login app on port 5001 stands in for the operator's login page, and the relying party is `openid-client`.
