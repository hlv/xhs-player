#!/usr/bin/env bash
# 构建扩展并覆盖解包目录 ~/xhsplayer-ext/（任务目录外唯一允许写入的路径），然后提示在 chrome://extensions 重载。
# 用法：bash scripts/update.sh [--skip-checks]
set -euo pipefail
cd "$(dirname "$0")/.."
TARGET="$HOME/xhsplayer-ext"

if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" >/dev/null
  nvm use 20 >/dev/null
fi
node -e 'if (+process.versions.node.split(".")[0] < 20) { console.error("需要 Node ≥ 20，当前 " + process.version); process.exit(1); }'

if [ "${1:-}" != "--skip-checks" ]; then
  npx tsc --noEmit
  npx eslint .
  npx vitest run --reporter=dot
fi
npx wxt build

OUT=".output/chrome-mv3"
[ -f "$OUT/manifest.json" ] || { echo "构建产物缺失：$OUT/manifest.json" >&2; exit 1; }
case "$TARGET" in "$HOME/xhsplayer-ext") ;; *) echo "拒绝写入非约定路径：$TARGET" >&2; exit 1 ;; esac

mkdir -p "$TARGET"
# 只清空目标目录内容（保留目录本身，Chrome 记住的是这个路径）
find "$TARGET" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
cp -R "$OUT"/. "$TARGET"/
VER=$(node -p 'require("./'"$OUT"'/manifest.json").version')
echo
echo "已更新 $TARGET（版本 $VER）。"
echo "下一步：打开 chrome://extensions → 找到「XHS Player」→ 点「重新加载」（首次：开启开发者模式 →「加载已解压的扩展程序」→ 选 $TARGET）。"
echo "重载后，已打开的小红书标签页需刷新一次，内容脚本才会生效。"
