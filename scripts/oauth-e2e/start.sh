#!/usr/bin/env bash
# Starts two independent Conduit stacks (A = provider, B = client) from source.
# Needs: built core/database/router/authentication, docker (mongo:8), redis-server.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUN="${OAUTH_E2E_DIR:-/tmp/oauth-e2e}"
mkdir -p "$RUN"
# throwaway credentials for the local stacks, generated per run; lib.mjs reads them back
rand() { node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))'; }
export MASTER_KEY="$(rand)" GRPC_KEY="$(rand)" INITIAL_ADMIN_PASSWORD="$(rand)"
printf '{"masterKey":"%s","initialAdminPassword":"%s","adminPassword":"%s"}\n' \
  "$MASTER_KEY" "$INITIAL_ADMIN_PASSWORD" "$(rand)" > "$RUN/credentials.json"
chmod 600 "$RUN/credentials.json"
export CONDUIT_OAUTH_ALLOW_PRIVATE_HOSTS=true
export NODE_ENV=development

if ! docker ps --format '{{.Names}}' | grep -qx oauth-e2e-mongo; then
  docker rm -f oauth-e2e-mongo >/dev/null 2>&1 || true
  docker run -d --name oauth-e2e-mongo --network host mongo:8 \
    mongod --replSet rs0 --bind_ip 127.0.0.1 --port 27017 >/dev/null
  until docker exec oauth-e2e-mongo mongosh --quiet --eval 'db.adminCommand({ping:1}).ok' >/dev/null 2>&1; do sleep 1; done
  docker exec oauth-e2e-mongo mongosh --quiet --eval \
    'try{rs.status().ok}catch(e){rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})}' >/dev/null
  until docker exec oauth-e2e-mongo mongosh --quiet --eval 'quit(rs.status().myState===1?0:1)' >/dev/null 2>&1; do sleep 1; done
fi

start_stack() { # name adminPort grpcPort clientPort redisPort portBase
  local n=$1 admin=$2 grpc=$3 client=$4 redis=$5 base=$6
  redis-server --port "$redis" --save '' --appendonly no --daemonize yes \
    --pidfile "$RUN/redis-$n.pid" --logfile "$RUN/redis-$n.log" --dir "$RUN" >/dev/null
  export REDIS_HOST=127.0.0.1 REDIS_PORT=$redis REDIS_KEY_PREFIX="e2e$n:"
  export DB_TYPE=mongodb DB_CONN_URI="mongodb://127.0.0.1:27017/conduit_$n?replicaSet=rs0"
  export CONDUIT_SERVER="127.0.0.1:$grpc"
  launch() { # name script env...
    local name=$1 script=$2; shift 2
    env "$@" nohup node "$ROOT/$script" >"$RUN/$n-$name.log" 2>&1 &
    echo $! >"$RUN/$n-$name.pid"
  }
  launch core packages/core/dist/bin/www.js GRPC_PORT=$grpc ADMIN_HTTP_PORT=$admin ADMIN_SOCKET_PORT=$((admin+1)) \
    __DEFAULT_HOST_URL="http://localhost:$admin"
  sleep 6
  launch database modules/database/dist/index.js GRPC_PORT=$((base)) SERVICE_URL="127.0.0.1:$base"
  sleep 4
  launch router modules/router/dist/index.js GRPC_PORT=$((base+1)) SERVICE_URL="127.0.0.1:$((base+1))" \
    CLIENT_HTTP_PORT=$client CLIENT_SOCKET_PORT=$((client+1)) __DEFAULT_HOST_URL="http://localhost:$client"
  launch authentication modules/authentication/dist/index.js GRPC_PORT=$((base+2)) SERVICE_URL="127.0.0.1:$((base+2))"
  launch authorization modules/authorization/dist/index.js GRPC_PORT=$((base+3)) SERVICE_URL="127.0.0.1:$((base+3))"
}

start_stack a 3030 55152 3000 6401 55160
start_stack b 4030 56152 4000 6402 56160
echo "started; logs in $RUN. Waiting for admin APIs..."
for p in 3030 4030; do until curl -sf -H "masterkey: $MASTER_KEY" "http://localhost:$p/ready" >/dev/null 2>&1; do sleep 1; done; done
echo ready
