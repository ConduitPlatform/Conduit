#!/bin/sh
# Prepares docker/.env for the compose files: creates it from .env.example and generates every
# required secret that is still blank. Values that are already set are kept, so it is safe to run again.
#
# Usage: ./setup-env.sh [--postgres]
#   --postgres  use PostgreSQL instead of MongoDB (docker-compose.yml only, new .env files only)

set -eu
umask 077
cd "$(dirname "$0")"

engine='mongodb'
case "${1:-}" in
  '') ;;
  --postgres) engine='postgres' ;;
  *) echo "Usage: $0 [--postgres]" >&2; exit 2 ;;
esac

random_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$1"
  else
    od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'
  fi
}

# Value of a key in .env, without quotes
get() {
  sed -n "s/^$1=//p" .env | tail -n 1 | sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# Replaces a key in .env, or adds it
put() {
  tmp=$(mktemp ./.env.XXXXXX)
  KEY="$1" VALUE="$2" awk '
    index($0, ENVIRON["KEY"] "=") == 1 { if (!done) print ENVIRON["KEY"] "=\"" ENVIRON["VALUE"] "\""; done = 1; next }
    { print }
    END { if (!done) print ENVIRON["KEY"] "=\"" ENVIRON["VALUE"] "\"" }
  ' .env > "$tmp"
  mv "$tmp" .env
}

generate() {
  value=$(random_hex "$2")
  if [ "${#value}" -ne $(($2 * 2)) ]; then
    echo "Could not generate a random value for $1." >&2
    exit 1
  fi
  put "$1" "$value"
  echo "Generated $1"
}

created='false'
v16='false'
if [ ! -f .env ]; then
  cp .env.example .env
  created='true'
  # The images of the version these compose files belong to
  version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' ../package.json 2>/dev/null | head -n 1)
  if [ -n "$version" ]; then put IMAGE_TAG "$version"; fi
  # The admin panel tagged "latest" is the last stable one. A prerelease needs the one released with it.
  case "$version" in *-*) put UI_IMAGE_TAG "v$version" ;; esac
elif [ "$engine" = 'postgres' ] && [ "$(get DB_TYPE)" != 'postgres' ]; then
  echo '.env already exists for another database engine; edit it by hand or remove it first.' >&2
  exit 1
elif ! grep -q '^REDIS_PASSWORD=' .env; then
  v16='true'
fi

[ -n "$(get DB_USER)" ] || put DB_USER conduit
[ -n "$(get DB_PASS)" ] || generate DB_PASS 24
[ -n "$(get REDIS_PASSWORD)" ] || generate REDIS_PASSWORD 24
[ -n "$(get GRPC_KEY)" ] || generate GRPC_KEY 32
# Core refuses to start with the default master key of 0.16
case "$(get CORE_MASTER_KEY)" in
  '' | [Mm]4[Ss][Tt]3[Rr][Kk]3[Yy]) generate CORE_MASTER_KEY 32 ;;
esac

# Earlier versions of .env left the database profile to the command line
if ! grep -q '^COMPOSE_PROFILES=' .env; then
  case "$(get DB_TYPE)" in
    '' | mongodb) put COMPOSE_PROFILES mongodb ;;
    postgres) put COMPOSE_PROFILES postgres ;;
  esac
fi

# Local storage serves files on the port that 0.16 published Loki on
[ "$(get LOKI_PORT)" != '3100' ] || put LOKI_PORT 3101

if [ "$created" = 'true' ] && [ "$engine" = 'postgres' ]; then
  put COMPOSE_PROFILES postgres
  put DB_TYPE postgres
  put DB_PORT 5432
  put DB_CONN_URI "postgres://$(get DB_USER):$(get DB_PASS)@conduit-postgres:5432/conduit"
fi

if [ "$v16" = 'true' ]; then
  echo "This .env is from Conduit 0.16 or an early 0.17 alpha, whose database volumes do not work with 0.17." >&2
  echo "Follow 'Upgrading from 0.16' in deploy/docker/README.md before you start Conduit." >&2
fi
echo 'docker/.env is ready. Keep it private and out of version control.'
echo 'Start Conduit with: docker compose up -d'
echo 'or, for the standalone image: docker compose -f docker-compose.standalone.yml up -d'
