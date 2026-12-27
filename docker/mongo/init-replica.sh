#!/bin/bash
set -euo pipefail
HOST="${MONGO_HOST:-conduit-mongo}"
USER="${MONGO_INITDB_ROOT_USERNAME:?MONGO_INITDB_ROOT_USERNAME is required}"
PASS="${MONGO_INITDB_ROOT_PASSWORD:?MONGO_INITDB_ROOT_PASSWORD is required}"

mongo_eval() {
  mongosh --host "$HOST" -u "$USER" -p "$PASS" --authenticationDatabase admin --quiet --eval "$1"
}

# Without a limit, "docker compose up" would hang on a database that never gets ready.
TIMEOUT="${MONGO_INIT_TIMEOUT:-120}"
check_timeout() {
  if [ "$SECONDS" -ge "$TIMEOUT" ]; then
    echo "MongoDB is not ready after ${TIMEOUT} seconds. See 'docker logs conduit-mongo'." >&2
    echo "It does not start on a volume of Conduit 0.16, see 'Upgrading from 0.16' in deploy/docker/README.md," >&2
    echo "and it refuses the login if DB_USER or DB_PASS changed after the volume was created." >&2
    exit 1
  fi
}

until mongo_eval 'db.adminCommand({ ping: 1 })' >/dev/null 2>&1; do
  check_timeout
  sleep 2
done

# rs.status() throws (NotYetInitialized) before initiate.
until mongo_eval '
  let initialized = false;
  try {
    initialized = rs.status().ok === 1;
  } catch (e) {}
  if (initialized) {
    quit(0);
  }
  const result = rs.initiate({
    _id: "rs0",
    members: [{ _id: 0, host: "'"$HOST"':27017" }]
  });
  if (result.ok !== 1) {
    printjson(result);
    quit(1);
  }
'; do
  check_timeout
  sleep 2
done

# Mongoose with replicaSet=rs0 only selects a PRIMARY (myState === 1).
until mongo_eval 'try { const s = rs.status(); quit(s.ok === 1 && s.myState === 1 ? 0 : 1); } catch (e) { quit(1); }' >/dev/null 2>&1; do
  check_timeout
  sleep 1
done
