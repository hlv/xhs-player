#!/usr/bin/env bash
# 发布 GitHub Release：v<package.json 版本>，附件 = 插件 zip + 安装说明 HTML。
# 前置：已改 package.json 版本号、在 README「版本历史」顶部写好该版本的一行、提交并推送到 origin/main。
# 用法：bash scripts/release.sh [--dry-run] [--skip-checks]
#   --dry-run      只做检查、打包、生成说明并打印，不创建 Release
#   --skip-checks  跳过 typecheck / lint / 单测 / e2e（只构建）
set -euo pipefail
cd "$(dirname "$0")/.."

DRY=0; CHECKS=1
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --skip-checks) CHECKS=0 ;;
    *) echo "未知参数：$a" >&2; exit 2 ;;
  esac
done
die() { echo "✗ $*" >&2; exit 1; }

command -v gh >/dev/null || die "需要 gh（GitHub CLI），并已 gh auth login"
if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" >/dev/null; nvm use 20 >/dev/null 2>&1 || true; fi
node -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' || die "需要 Node ≥ 20，当前 $(node -v)"

VER=$(node -p 'require("./package.json").version')
TAG="v$VER"
echo "== 发布 $TAG"

# 1) 仓库状态：main、干净、已推送
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || die "当前不在 main 分支"
[ -z "$(git status --porcelain)" ] || die "工作区有未提交的改动"
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || die "HEAD 与 origin/main 不一致（先 git push）"

# 2) 版本未发布过（dry-run 只提示）
if gh release view "$TAG" >/dev/null 2>&1; then
  [ $DRY = 1 ] && echo "! $TAG 已存在（dry-run 继续）" || die "$TAG 已发布过；先改 package.json 版本号"
fi

# 3) 本版更新说明：取 README「版本历史」里 v<版本> 那一行
CHANGES=$(grep -m1 -E "^> - v${VER//./\\.} " README.md | sed -E 's/^> - v[^：]*：//') || true
[ -n "$CHANGES" ] || die "README 版本历史里没有 v$VER 的条目"

# 4) 检查 + 构建 + 打包
if [ $CHECKS = 1 ]; then
  npx tsc --noEmit
  npx eslint .
  npx vitest run --reporter=dot
  npm run test:e2e   # 含 wxt build
else
  npx wxt build
fi
[ "$(node -p 'require("./.output/chrome-mv3/manifest.json").version')" = "$VER" ] || die "构建产物版本与 package.json 不一致"
bash scripts/pack.sh

# 5) 附件与说明（GitHub 会去掉附件名里的中文，说明文件用英文名 + 中文显示名）
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
cp "dist/XHS-Player-安装说明.html" "$TMP/XHS-Player-install-guide.html"
ZIP="dist/xhs-player-$VER.zip"
[ -f "$ZIP" ] || die "缺少 $ZIP"
cat > "$TMP/notes.md" <<EOF
把小红书上收藏的音乐视频整理成播放列表，在 Chrome / Edge 里连续播放。

## 本版更新

$CHANGES

## 下载哪个

| 文件 | 用途 |
|---|---|
| **XHS-Player-install-guide.html** | 安装 / 更新说明（图文，分 Windows / Mac、Chrome / Edge）。**先下载这个，双击用浏览器打开看** |
| **xhs-player-$VER.zip** | 插件本体。解压后得到 \`XHS Player\` 文件夹，按说明加载 |

已经装过旧版：看说明里的「更新到新版」。**不要点「移除」**，移除会删掉所有播放列表。

完整功能见 [README](https://github.com/hlv/xhs-player#readme)。

## 注意

- 只读、限速：插件对小红书的请求每分钟最多一次，遇到验证页自动停 4 小时；不会点赞、评论或发任何东西
- 数据只存在本机浏览器；导出的列表文件含笔记分享参数，等同分享链接，只发给信任的人
- 仅供个人整理收藏使用，与小红书无关；内容版权归原作者所有
EOF

if [ $DRY = 1 ]; then
  echo; echo "== dry-run：将创建 $TAG（目标 $(git rev-parse --short HEAD)），附件："
  ls -l "$ZIP" "$TMP/XHS-Player-install-guide.html"
  echo; echo "== Release 说明："; cat "$TMP/notes.md"
  exit 0
fi

gh release create "$TAG" --target main --title "XHS Player $VER" --notes-file "$TMP/notes.md" \
  "$ZIP#xhs-player-$VER.zip（插件本体）" \
  "$TMP/XHS-Player-install-guide.html#安装说明（先看这个）"
echo "✓ 已发布 $TAG"
