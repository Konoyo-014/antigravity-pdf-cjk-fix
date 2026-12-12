#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_BUNDLE="$HOME/Applications/Antigravity Plus.app"
BIN_DIR="$HOME/.local/bin"
CLI_LINK="$BIN_DIR/agy-plus"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST_LABEL="org.antigravity-pdf-cjk-fix.watcher"
PLIST_FILE="$LAUNCH_AGENTS_DIR/$PLIST_LABEL.plist"
DATA_DIR="$HOME/Library/Application Support/antigravity-pdf-cjk-fix"
LOG_DIR="$HOME/Library/Logs/antigravity-pdf-cjk-fix"
CONFIG_DIR="$HOME/.config/antigravity-pdf-cjk-fix"
CONFIG_FILE="$CONFIG_DIR/config.json"

WITH_I18N=false
I18N_REPO=""
TARGET_APP="/Applications/Antigravity.app"

while [ $# -gt 0 ]; do
  case "$1" in
    --with-i18n)
      WITH_I18N=true
      shift
      ;;
    --i18n-repo)
      I18N_REPO="$2"
      shift 2
      ;;
    --i18n-repo=*)
      I18N_REPO="${1#--i18n-repo=}"
      shift
      ;;
    --app)
      TARGET_APP="$2"
      shift 2
      ;;
    --app=*)
      TARGET_APP="${1#--app=}"
      shift
      ;;
    --help|-h)
      echo "用法: ./scripts/install-macos.sh [--with-i18n] [--i18n-repo <路径>] [--app <Antigravity.app路径>]"
      exit 0
      ;;
    *)
      echo "未识别参数: $1" >&2
      exit 2
      ;;
  esac
done

mkdir -p "$HOME/Applications" "$BIN_DIR" "$LAUNCH_AGENTS_DIR" "$DATA_DIR" "$LOG_DIR" "$CONFIG_DIR"

if [ "$WITH_I18N" = true ] && [ -z "$I18N_REPO" ]; then
  I18N_REPO="$DATA_DIR/Antigravity-Chinese-Localization"
  if [ -d "$I18N_REPO/.git" ]; then
    echo "正在更新已有 Antigravity-Chinese-Localization 仓库..."
    git -C "$I18N_REPO" pull --ff-only
  else
    echo "正在克隆 Antigravity-Chinese-Localization 到 $I18N_REPO ..."
    git clone --depth 1 https://github.com/antigravity-cn-community/Antigravity-Chinese-Localization.git "$I18N_REPO"
  fi
fi

if [ -n "$I18N_REPO" ]; then
  ABS_I18N_REPO="$(cd "$I18N_REPO" && pwd)"
  python3 -c 'import json, sys; open(sys.argv[1], "w", encoding="utf-8").write(json.dumps({"i18nRepo": sys.argv[2]}, ensure_ascii=False, indent=2) + "\n")' "$CONFIG_FILE" "$ABS_I18N_REPO"
  echo "已写入汉化仓库配置: $CONFIG_FILE -> $ABS_I18N_REPO"
fi

chmod +x "$REPO_DIR/bin/agy-plus.mjs" "$REPO_DIR/bin/agy-plus-watcher.sh"
ln -sf "$REPO_DIR/bin/agy-plus.mjs" "$CLI_LINK"

mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"

if [ -f "$TARGET_APP/Contents/Resources/icon.icns" ]; then
  cp "$TARGET_APP/Contents/Resources/icon.icns" "$APP_BUNDLE/Contents/Resources/icon.icns"
fi

cat > "$APP_BUNDLE/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Antigravity Plus</string>
  <key>CFBundleExecutable</key>
  <string>AntigravityPlus</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>org.antigravity-pdf-cjk-fix.launcher</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Antigravity Plus</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

cat > "$APP_BUNDLE/Contents/MacOS/AntigravityPlus" <<EOF
#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:\${PATH:-}"
TOOL_ENTRY="$REPO_DIR/bin/agy-plus.mjs"
LOG_DIR="\$HOME/Library/Logs/antigravity-pdf-cjk-fix"
mkdir -p "\$LOG_DIR"

show_alert() {
  local title="\$1"
  local msg="\$2"
  /usr/bin/osascript \\
    -e 'on run argv' \\
    -e 'activate' \\
    -e 'display alert (item 1 of argv) message (item 2 of argv) as warning' \\
    -e 'end run' \\
    -- "\$title" "\$msg" >/dev/null 2>&1 || true
}

node_major_ge_20() {
  local bin="\$1"
  [ -x "\$bin" ] || return 1
  local major
  major="\$("\$bin" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
  [ "\$major" -ge 20 ] 2>/dev/null
}

resolve_node() {
  local nvm_cand
  while IFS= read -r nvm_cand; do
    if [ -n "\$nvm_cand" ] && node_major_ge_20 "\$nvm_cand"; then
      echo "\$nvm_cand"
      return 0
    fi
  done < <(ls -1d "\$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -Vr || true)

  for cand in \\
    "\$HOME/.local/bin/node" \\
    "/opt/homebrew/bin/node" \\
    "/usr/local/bin/node" \\
    "\$(command -v node 2>/dev/null || true)"; do
    if [ -n "\$cand" ] && node_major_ge_20 "\$cand"; then
      echo "\$cand"
      return 0
    fi
  done
  return 1
}

NODE_BIN="\$(resolve_node || true)"
if [ -z "\$NODE_BIN" ]; then
  show_alert "Antigravity Plus 启动失败" "未找到 Node.js (>= 20)。"
  exit 1
fi

FORWARD_ARGS=()
for arg in "\$@"; do
  case "\$arg" in
    -psn_*) ;;
    *) FORWARD_ARGS+=("\$arg") ;;
  esac
done

READY_FILE="\$(mktemp "\$LOG_DIR/ready.XXXXXX")"
ERR_FILE="\$(mktemp "\$LOG_DIR/err.XXXXXX")"
rm -f "\$READY_FILE"
trap 'rm -f "\$READY_FILE" "\$ERR_FILE"' EXIT

nohup "\$NODE_BIN" "\$TOOL_ENTRY" --gui --ready-file "\$READY_FILE" \${FORWARD_ARGS[@]+"\${FORWARD_ARGS[@]}"} >/dev/null 2>"\$ERR_FILE" </dev/null &
CHILD_PID=\$!

for _ in \$(seq 1 325); do
  if [ -f "\$READY_FILE" ]; then
    STATUS_OUT="\$("\$NODE_BIN" -e '
      const fs = require("fs");
      const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (d.ok) { console.log("OK"); }
      else { console.log("ERR:" + String(d.error || "未知错误").slice(0, 300)); }
    ' "\$READY_FILE" 2>/dev/null || echo "ERR:无法读取启动状态")"
    if [ "\$STATUS_OUT" = "OK" ]; then
      exit 0
    fi
    show_alert "Antigravity Plus" "\${STATUS_OUT#ERR:}"
    exit 1
  fi
  if ! kill -0 "\$CHILD_PID" 2>/dev/null; then
    wait "\$CHILD_PID" || true
    if [ -s "\$ERR_FILE" ]; then
      ERR_TEXT="\$("\$NODE_BIN" -e 'const fs=require("fs"); console.log(fs.readFileSync(process.argv[1],"utf8").trim().slice(0,300));' "\$ERR_FILE" 2>/dev/null || echo "启动失败")"
      show_alert "Antigravity Plus" "\$ERR_TEXT"
      exit 1
    fi
    exit 0
  fi
  sleep 0.2
done

show_alert "Antigravity Plus" "等待 Antigravity 就绪超时，请检查 ~/Library/Logs/antigravity-pdf-cjk-fix/launcher.log。"
exit 1
EOF

chmod +x "$APP_BUNDLE/Contents/MacOS/AntigravityPlus"
codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1

cat > "$PLIST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$PLIST_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$REPO_DIR/bin/agy-plus-watcher.sh</string>
  </array>
  <key>WatchPaths</key>
  <array>
    <string>/Applications/Antigravity.app/Contents/Info.plist</string>
    <string>$HOME/Applications/Antigravity.app/Contents/Info.plist</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/watcher.out.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/watcher.err.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$PLIST_LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_FILE"

echo "安装完成："
echo "  桌面应用: $APP_BUNDLE"
echo "  命令入口: $CLI_LINK"
echo "  更新监听: $PLIST_FILE"
