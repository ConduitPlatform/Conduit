#!/usr/bin/env bash
# Upgrades 0.16 with data to the images of this checkout, as "Upgrading from 0.16" in
# deploy/docker/README.md describes, and checks that both versions answer the same.
#
# Usage: run.sh <mongodb|postgres>
# Needs: Docker, Node 24, git with the tag of 0.16, and the images of bake.hcl.
set -euo pipefail
DB=$1
OLD=${OLD_VERSION:-v0.16.35}
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
export UPGRADE_E2E_DIR="${UPGRADE_E2E_DIR:-/tmp/upgrade-e2e}"
RUN=$UPGRADE_E2E_DIR
# Chat of 0.16 does not start on a new PostgreSQL
if [ "$DB" = mongodb ]; then export CHAT=true; else export CHAT=false; fi

step() { echo; echo "== $*"; }
old() { (cd "$RUN/old/docker" && docker compose --profile "$DB" "$@"); }
new() { (cd "$RUN/new/docker" && docker compose "$@"); }
set_env() { sed -i "s|^$2=.*|$2=\"$3\"|" "$1"; }
get_env() { sed -n "s/^$2=\"\(.*\)\"/\1/p" "$1"; }

stop() {
  for version in old new; do
    [ -d "$RUN/$version/docker" ] || continue
    "$version" logs --no-color > "$RUN/$version.log" 2>&1 || true
    "$version" --profile '*' down -v --remove-orphans > /dev/null 2>&1 || true
  done
}
trap stop EXIT

rm -rf "$RUN" && mkdir -p "$RUN/old" "$RUN/new"
git -C "$ROOT" archive "$OLD" docker | tar x -C "$RUN/old"
cp -r "$ROOT/docker" "$ROOT/package.json" "$RUN/new"

step "Start $OLD on $DB"
env="$RUN/old/docker/.env"
set_env "$env" IMAGE_TAG "$OLD"
if [ "$DB" = postgres ]; then
  set_env "$env" DB_TYPE postgres
  set_env "$env" DB_PORT 5432
  set_env "$env" DB_CONN_URI postgres://conduit:pass@conduit-postgres:5432/conduit
fi
# Its access views need MongoDB 5, which its compose file does not have
sed -i 's|library/mongo:4.4.15|library/mongo:5.0|' "$RUN/old/docker/docker-compose.yml"
services=(core database router authentication authorization storage email sms push-notifications)
[ "$CHAT" = true ] && services+=(chat)
old up -d "${services[@]}"

step "Fill it"
MASTER_KEY=M4ST3RK3Y node "$HERE/seed.mjs"

dump() {
  # 0.16 makes and drops views at any time
  old stop database
  if [ "$DB" = mongodb ]; then
    old exec -T mongodb sh -c 'mongodump --quiet --archive --gzip -u "$MONGO_INITDB_ROOT_USERNAME" \
      -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db conduit' > "$RUN/$1"
  else
    old exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" conduit' > "$RUN/$1"
  fi
  test -s "$RUN/$1"
  old start database
}

step "Dump the data, once more with leftovers of older versions, and stop $OLD"
dump plain
MASTER_KEY=M4ST3RK3Y node "$HERE/leftovers.mjs"
dump leftovers
old cp storage:/var/tmp "$RUN/files"
old --profile '*' down

env="$RUN/new/docker/.env"
cp "$RUN/old/docker/.env" "$env"
set_env "$env" IMAGE_TAG "${NEW_VERSION:-upgrade-e2e}"
set_env "$env" COMPOSE_PROJECT_NAME conduit-017
"$RUN/new/docker/setup-env.sh"
MASTER_KEY="$(get_env "$env" CORE_MASTER_KEY)"
export MASTER_KEY

for data in plain leftovers; do
  step "Restore the dump ($data)"
  if [ "$DB" = mongodb ]; then
    new up -d --wait mongodb
    new up mongo-init-replica
    new exec -T mongodb sh -c 'mongorestore --quiet --archive --gzip -u "$MONGO_INITDB_ROOT_USERNAME" \
      -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin' < "$RUN/$data"
  else
    new up -d --wait postgres
    new exec -T postgres sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" conduit' < "$RUN/$data" > /dev/null
  fi

  step "Start the new version"
  services=(core database router authentication authorization storage communications chat)
  new create "${services[@]}"
  new cp "$RUN/files/." storage:/var/tmp
  new run --rm --no-deps -u root --entrypoint chown storage -R node:node /var/tmp
  new up -d "${services[@]}"

  step "Compare ($data)"
  ADMIN_PASSWORD="$(until new logs --no-color --no-log-prefix core | sed -n 's/^ *Password: *//p' | grep .; do sleep 1; done | head -n 1)"
  export ADMIN_PASSWORD
  node "$HERE/verify.mjs" "$data"
  new logs --no-color > "$RUN/new-$data.log" 2>&1
  [ "$data" = leftovers ] || new --profile '*' down -v
done
