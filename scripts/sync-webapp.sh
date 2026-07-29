#!/usr/bin/env bash
# 构建 Web 应用并同步产物到鸿蒙壳 rawfile（用 bash 执行，本目录禁止 chmod）
set -euo pipefail

# 加载 nvm（非交互式 shell 需要）
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
# 如果 nvm 默认版本不符合要求，切换到已知可用的版本
CURRENT_NODE=$(node --version 2>/dev/null || echo "none")
if [ "$CURRENT_NODE" != "v22.23.1" ]; then
  nvm use --delete-prefix v22.23.1 2>/dev/null || true
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT/app"
DEST="$ROOT/harmony/entry/src/main/resources/resfile/webapp"

cd "$APP_DIR"
npm run build

rm -rf "$DEST"
mkdir -p "$DEST"
cp -r "$APP_DIR/dist/." "$DEST/"

echo "已同步 $(find "$DEST" -type f | wc -l) 个文件 -> $DEST"
