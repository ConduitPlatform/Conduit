#!/bin/bash
set -euo pipefail
HOST="${MONGO_HOST:-conduit-mongo}"
USER="${MONGO_INITDB_ROOT_USERNAME:?MONGO_INITDB_ROOT_USERNAME is required}"
PASS="${MONGO_INITDB_ROOT_PASSWORD:?MONGO_INITDB_ROOT_PASSWORD is required}"

mongo_eval() {
  mongosh --host "$HOST" -u "$USER" -p "$PASS" --authenticationDatabase admin --quiet --eval "$1"
}

until mongo_eval 'db.adminCommand({ ping: 1 })' >/dev/null 2>&1; do
  sleep 2
done

# rs.status() throws (NotYetInitialized) before initiate.
mongo_eval '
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
'

# Mongoose with replicaSet=rs0 only selects a PRIMARY (myState === 1).
until mongo_eval 'try { const s = rs.status(); quit(s.ok === 1 && s.myState === 1 ? 0 : 1); } catch (e) { quit(1); }' >/dev/null 2>&1; do
  sleep 1
done
