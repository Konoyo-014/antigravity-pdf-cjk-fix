#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"
export GIT_TERMINAL_PROMPT=0

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TOOL_ENTRY="$SCRIPT_DIR/agy-plus.mjs"

node_major_ge_20() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  local major
  major="$("$bin" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
  [ "$major" -ge 20 ] 2>/dev/null
}

resolve_node() {
  local nvm_cand
  while IFS= read -r nvm_cand; do
    if [ -n "$nvm_cand" ] && node_major_ge_20 "$nvm_cand"; then
      echo "$nvm_cand"
      return 0
    fi
  done < <(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -Vr || true)

  for cand in \
    "$HOME/.local/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "$(command -v node 2>/dev/null || true)"; do
    if [ -n "$cand" ] && node_major_ge_20 "$cand"; then
      echo "$cand"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(resolve_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "[Antigravity Plus Watcher] Node.js >= 20 not found" >&2
  exit 1
fi

exec "$NODE_BIN" "$TOOL_ENTRY" --watch-check
