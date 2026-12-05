# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Sourced by matrix.sh and stack.sh: one default for TT_HOME, the Node a Kibana tree needs, and the
# user its commands run as.
export TT_HOME=${TT_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}/tocharian-tests}

# find_node <kibana source>: prints the bin directory of exactly the Node in its .nvmrc (every
# version has that file; .node-version is gone from 9.5.7).
# Looks at NODE_DIR, then each directory of NODE_DIRS (space separated), then the PATH.
find_node() {
  local want dir
  want=$(tr -d 'v[:space:]' < "$1/.nvmrc") || return 1
  [ -n "$want" ] || return 1
  for dir in ${NODE_DIR:-} ${NODE_DIRS:-}; do
    if [ "$("$dir/bin/node" -v 2>/dev/null)" = "v$want" ]; then echo "$dir/bin"; return 0; fi
  done
  if [ "$(node -v 2>/dev/null)" = "v$want" ]; then dirname "$(command -v node)"; return 0; fi
  echo "Node $want (from $1/.nvmrc) not found in NODE_DIR, NODE_DIRS or the PATH" >&2
  return 1
}

# owner_prefix <dir>: sets AS_OWNER, the command prefix that runs a command as the owner of <dir>.
# Kibana's own commands never run as another user than the tree's owner: git refuses that, and the
# tree's Bazel links and caches would end up with files its owner cannot read.
owner_prefix() {
  local uid home
  AS_OWNER=()
  uid=$(python3 -c 'import os,sys; print(os.stat(sys.argv[1]).st_uid)' "$1") || return 1
  [ "$uid" != "$(id -u)" ] || return 0
  [ "$(id -u)" = 0 ] || { echo "$1 belongs to another user (uid $uid)" >&2; return 1; }
  home=$(getent passwd "$uid" | cut -d: -f6)
  [ -n "$home" ] || { echo "$1 belongs to uid $uid, which has no account" >&2; return 1; }
  # shellcheck disable=SC2034  # used by matrix.sh
  AS_OWNER=(runuser -u "$(getent passwd "$uid" | cut -d: -f1)" -- env "HOME=$home")
}
