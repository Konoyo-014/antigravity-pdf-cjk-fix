#!/usr/bin/env bash
set -euo pipefail

PURGE=false
if [ "${1:-}" = "--purge" ]; then
  PURGE=true
fi

APP_BUNDLE="$HOME/Applications/Antigravity Plus.app"
CLI_LINK="$HOME/.local/bin/agy-plus"
PLIST_LABEL="org.antigravity-pdf-cjk-fix.watcher"
PLIST_FILE="$HOME/Library/LaunchAgents/$PLIST_LABEL.plist"
DATA_DIR="$HOME/Library/Application Support/antigravity-pdf-cjk-fix"
LOG_DIR="$HOME/Library/Logs/antigravity-pdf-cjk-fix"
CONFIG_DIR="$HOME/.config/antigravity-pdf-cjk-fix"

launchctl bootout "gui/$(id -u)/$PLIST_LABEL" 2>/dev/null || true
rm -f "$PLIST_FILE" "$CLI_LINK"
rm -rf "$APP_BUNDLE"

if [ "$PURGE" = true ]; then
  rm -rf "$DATA_DIR" "$LOG_DIR" "$CONFIG_DIR"
fi

echo "卸载完成（未改动官方 /Applications/Antigravity.app）。"
