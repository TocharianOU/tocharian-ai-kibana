#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# A temporary test stack for one Kibana version: Elasticsearch + Kibana with the plugin + the mock
# model, on 127.0.0.1 only. Runs on the build server (Docker).
#
#   stack.sh up   <kibana version> <plugin zip> [port base]   start (or restart Kibana with a new zip)
#   stack.sh down <kibana version>                             remove containers and data
#   stack.sh logs <kibana version> [service]                   last log lines
#
# Ports: Elasticsearch <base>+200, Kibana <base>+601, mock model <base>+80 (default base 19000).
# State lives in $TT_HOME/<version> (default: see ../env.sh):
#   secrets.env  generated passwords and keys (mode 600, never printed)
#   stack.env    what the tests read (STACK_ENV=<this file>): URLs, admin, mock log
#   mock/        the mock model's request log
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
TESTS=$(cd "$HERE/.." && pwd)
. "$TESTS/env.sh"
cmd=${1:?up|down|logs}; VER=${2:?kibana version}
DIR="$TT_HOME/$VER"
PROJECT="${TT_PROJECT:-tt}-${VER//./-}"  # TT_PROJECT keeps other stacks of the same version apart
compose() { docker compose -p "$PROJECT" -f "$HERE/compose.yml" --env-file "$DIR/compose.env" "$@"; }
rand() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "${1:-32}"; }
say() { echo "[stack $VER] $*"; }

wait_for() { # <seconds> <command...>: retry until the command succeeds
  local t=$1; shift
  for _ in $(seq 1 "$t"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  return 1
}

write_compose_env() {
  # shellcheck disable=SC1091
  . "$DIR/secrets.env"
  umask 077
  cat > "$DIR/compose.env" <<EOF
KIBANA_VERSION=$VER
KIBANA_IMAGE=${KIBANA_IMAGE:-}
TESTS_DIR=$TESTS
STACK_DIR=$DIR
ES_PORT=$ES_PORT
KB_PORT=$KB_PORT
MOCK_PORT=$MOCK_PORT
ELASTIC_PASSWORD=$ELASTIC_PASSWORD
ESO_KEY=$ESO_KEY
SEC_KEY=$SEC_KEY
REP_KEY=$REP_KEY
KIBANA_TOKEN=${KIBANA_TOKEN:-}
EOF
}

case "$cmd" in
up)
  ZIP=${3:?plugin zip}; BASE=${4:-19000}
  [ -f "$ZIP" ] || { echo "no plugin zip at $ZIP"; exit 1; }
  unzip -p "$ZIP" 'kibana/*/kibana.json' | grep -q "\"kibanaVersion\": *\"$VER\"" || { echo "$ZIP is not built for Kibana $VER"; exit 1; }
  ES_PORT=$((BASE + 200)); KB_PORT=$((BASE + 601)); MOCK_PORT=$((BASE + 80))
  for p in $ES_PORT $KB_PORT $MOCK_PORT; do
    if ss -ltn | grep -q "127.0.0.1:$p " && ! docker ps --filter "label=com.docker.compose.project=$PROJECT" -q | grep -q .; then echo "port $p is taken"; exit 1; fi
  done
  mkdir -p "$DIR/mock" "$DIR/out"; chmod 700 "$DIR"
  touch "$DIR/mock/requests.jsonl"  # owned by this user, not by the container's root
  if [ ! -f "$DIR/secrets.env" ]; then
    (umask 077; printf 'ELASTIC_PASSWORD=%s\nESO_KEY=%s\nSEC_KEY=%s\nREP_KEY=%s\n' "$(rand 24)" "$(rand 32)" "$(rand 32)" "$(rand 32)" > "$DIR/secrets.env")
  fi
  # shellcheck disable=SC1091
  . "$DIR/secrets.env"

  # Kibana image with this plugin build (tagged by the zip's checksum: a new build, a new image)
  SUM=$(sha256sum "$ZIP" | cut -c1-12)
  KIBANA_IMAGE="tt-kibana:$VER-$SUM"
  if ! docker image inspect "$KIBANA_IMAGE" >/dev/null 2>&1; then
    say "building $KIBANA_IMAGE"
    CTX=$(mktemp -d); cp "$ZIP" "$CTX/plugin.zip"; cp "$HERE/Dockerfile.kibana" "$CTX/Dockerfile"
    docker build -q --build-arg KIBANA_VERSION="$VER" -t "$KIBANA_IMAGE" "$CTX" >/dev/null
    rm -rf "$CTX"
  fi
  KIBANA_TOKEN=""
  write_compose_env
  ES_URL="http://127.0.0.1:$ES_PORT"
  say "starting Elasticsearch and the mock model"
  compose up -d es mock >/dev/null
  wait_for 420 curl -sf -u "elastic:$ELASTIC_PASSWORD" "$ES_URL/_cluster/health?wait_for_status=yellow&timeout=1s" || { say "Elasticsearch did not start"; compose logs --tail 40 es; exit 1; }
  # a new cluster generates its basic license a moment after it starts: a Kibana started before
  # that caches "no license" and refuses licensed requests until its next refresh
  es_license() { curl -sf -u "elastic:$ELASTIC_PASSWORD" "$ES_URL/_license" | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin)["license"]["status"]=="active" else 1)'; }
  wait_for 120 es_license || { say "Elasticsearch has no license"; exit 1; }

  # Kibana authenticates with a service account token (no kibana_system password to manage)
  KIBANA_TOKEN=$(curl -sf -u "elastic:$ELASTIC_PASSWORD" -X POST "$ES_URL/_security/service/elastic/kibana/credential/token/tt-$(date +%s)" | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"]["value"])')
  write_compose_env
  say "starting Kibana ($KIBANA_IMAGE)"
  compose --profile kibana up -d --force-recreate kibana >/dev/null
  KB_URL="http://127.0.0.1:$KB_PORT"
  ready() { curl -sf -u "elastic:$ELASTIC_PASSWORD" "$KB_URL/api/status" | python3 -c 'import json,sys; s=json.load(sys.stdin); sys.exit(0 if s["status"]["overall"]["level"]=="available" else 1)'; }
  # since 9.0 this is an internal API: it needs the header Kibana's own pages send
  kb_license() { curl -sf -u "elastic:$ELASTIC_PASSWORD" -H 'x-elastic-internal-origin: kibana' "$KB_URL/api/licensing/info" | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin)["license"]["status"]=="active" else 1)'; }
  wait_for 420 ready || { say "Kibana did not become available"; compose logs --tail 60 kibana; exit 1; }
  wait_for 120 kb_license || { say "Kibana sees no license"; compose logs --tail 60 kibana; exit 1; }
  (umask 077; cat > "$DIR/stack.env" <<EOF
KIBANA_VERSION=$VER
KB_URL=$KB_URL
ES_URL=$ES_URL
KB_USER=elastic
KB_PASS=$ELASTIC_PASSWORD
STACK_DIR=$DIR
MOCK_LOG=$DIR/mock/requests.jsonl
MOCK_URL=http://mock:8080/v1
MOCK_HOST_URL=http://127.0.0.1:$MOCK_PORT/v1
PLUGIN_ZIP_SHA=$SUM
EOF
)
  say "ready: Kibana $KB_URL, Elasticsearch $ES_URL (STACK_ENV=$DIR/stack.env)"
  ;;
down)
  if [ -f "$DIR/compose.env" ]; then compose --profile kibana down -v --remove-orphans >/dev/null 2>&1 || true; fi
  rm -f "$DIR/compose.env" "$DIR/stack.env"
  say "removed"
  ;;
logs)
  compose --profile kibana logs --tail "${LINES:-80}" ${3:-}
  ;;
*)
  echo "usage: stack.sh up|down|logs <kibana version> ..."; exit 1 ;;
esac
