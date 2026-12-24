#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Prepares Kibana source trees for the release check, one after the other: a shallow clone of
# the release tag, the Node version it asks for (checksum verified) and `kbn bootstrap`.
# Low priority, so other services on the machine keep working.
# Run as root on the build server; everything belongs to BUILD_USER, which Kibana's tools need.
#
# usage: tools/tests/prepare.sh <dir for the source trees> <kibana version>...
#   BUILD_USER  the non-root user that owns the trees (default kbnbuild)
# A tree that is already there and bootstrapped is left alone. Exit status 0: all are ready.
set -uo pipefail
BASE=${1:?directory for the source trees}; shift
[ $# -gt 0 ] || { echo "which Kibana versions?"; exit 2; }
BUILD_USER=${BUILD_USER:-kbnbuild}
BUILD_HOME=$(getent passwd "$BUILD_USER" | cut -d: -f6)
[ -n "$BUILD_HOME" ] || { echo "no user $BUILD_USER"; exit 2; }
cd "$BASE" || exit 2
as_user() { nice -n 10 ionice -c3 runuser -u "$BUILD_USER" -- env HOME="$BUILD_HOME" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  YARN_NETWORK_TIMEOUT=600000 npm_config_fetch_timeout=600000 "$@"; }  # the disk may be busy for minutes

node_for() { # <node version>: installs it in node-<version>
  local dir="$BASE/node-$1" file="node-v$1-linux-x64.tar.xz" tmp
  [ -x "$dir/bin/node" ] && return 0
  tmp=$(mktemp -d) || return 1
  curl -fsSL "https://nodejs.org/dist/v$1/$file" -o "$tmp/$file" &&
    curl -fsSL "https://nodejs.org/dist/v$1/SHASUMS256.txt" | grep " $file\$" > "$tmp/sum" &&
    (cd "$tmp" && sha256sum -c --quiet sum) &&
    mkdir -p "$dir" && tar -xJf "$tmp/$file" -C "$dir" --strip-components=1 && chown -R "$BUILD_USER:" "$dir"
  local rc=$?
  rm -rf "$tmp"
  return $rc
}

prepare() { # <kibana version>
  local ver=$1 dir="$BASE/$1" node pm
  if [ ! -d "$dir" ]; then
    # into a temporary name first: a half-finished clone must not look ready
    rm -rf "$dir.part"
    git clone -q -c advice.detachedHead=false --depth 1 --branch "v$ver" https://github.com/elastic/kibana.git "$dir.part" || return 1
    chown -R "$BUILD_USER:" "$dir.part" && mv "$dir.part" "$dir" || return 1
  fi
  [ -f "$dir/.tt-bootstrapped" ] && return 0
  node=$(cat "$dir/.nvmrc") || return 1
  node_for "$node" || { echo "Node $node failed"; return 1; }
  node="$BASE/node-$node/bin"
  # pnpm from 8.19.22, 9.4.8, 9.5.5 and 9.6.0 on; 8.19.22 names it only in engines
  pm=$(python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); e=(p.get("engines") or {}).get("pnpm",""); print((p.get("packageManager") or ("pnpm@"+e.lstrip("~^") if e else "")).split("+")[0])' "$dir/package.json")
  [ -x "$node/yarn" ] || as_user env PATH="$node:$PATH" npm install -g yarn@1.22.22 || return 1
  case "$pm" in pnpm@*) as_user env PATH="$node:$PATH" corepack enable --install-directory "$node" pnpm || return 1 ;; esac
  local try
  for try in 1 2 3; do
    echo "== bootstrap, try $try of 3"
    (cd "$dir" && as_user env PATH="$node:$PATH" node scripts/kbn bootstrap) && break
    [ "$try" -lt 3 ] || return 1
    sleep 60
  done
  as_user touch "$dir/.tt-bootstrapped"
}

RC=0
for v in "$@"; do
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a Kibana version: $v"; exit 2; }
  if prepare "$v" > "$BASE/prepare-$v.log" 2>&1; then echo "$v ready $(date -u +%H:%M)"; else echo "$v FAILED $(date -u +%H:%M) (prepare-$v.log)"; RC=1; fi
done
echo "done ($RC)"
exit $RC
