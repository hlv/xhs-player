#!/usr/bin/env bash
# 打包给他人安装：dist/xhs-player-<版本>.zip + dist/XHS-Player-安装说明.html
#  - zip 内是固定名称的顶层文件夹「XHS Player/」（扩展文件 + 安装说明.html），解压位置不随版本号变，
#    便于「新文件覆盖旧文件夹」式升级（解压扩展的 ID 由加载路径决定，换路径 = 换扩展 = 看不到旧列表）。
#  - 安装说明另出一份独立 HTML，可先于 zip 发给对方阅读。
# 用法：bash scripts/pack.sh   （先 npm run build 或 npm run update）
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=".output/chrome-mv3"
[ -f "$OUT/manifest.json" ] || { echo "构建产物缺失：$OUT/manifest.json（先 npm run build）" >&2; exit 1; }
mkdir -p dist
python3 - "$OUT" <<'PY'
import json, os, re, sys, zipfile
out = sys.argv[1]
ver = json.load(open(os.path.join(out, 'manifest.json')))['version']
logo = open('assets/logo/logo.svg', encoding='utf-8').read()
logo = re.sub(r'<\?xml[^>]*\?>\s*', '', logo).replace('id="bg"', 'id="xpbg"').replace('url(#bg)', 'url(#xpbg)')
guide = open('scripts/install-guide.html', encoding='utf-8').read().replace('{{VERSION}}', ver).replace('{{LOGO}}', logo.strip())
assert '{{' not in guide
open('dist/XHS-Player-安装说明.html', 'w', encoding='utf-8').write(guide)
zp = f'dist/xhs-player-{ver}.zip'
with zipfile.ZipFile(zp, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(out):
        dirs[:] = sorted(d for d in dirs if d != '_metadata')
        for f in sorted(files):
            p = os.path.join(root, f)
            z.write(p, 'XHS Player/' + os.path.relpath(p, out))
    z.writestr('XHS Player/安装说明.html', guide)
print(f'{zp}\ndist/XHS-Player-安装说明.html')
PY
