/*
 * R-1：内核代码（T1 队列/状态机、K1 库，及其依赖的 shared 契约）不得出现平台 URL、JSON 路径或选择器。
 * 内核目录 = src/extension/core/ + src/shared/。平台知识只允许在 src/extension/xhs/（适配层，B5′ 前的 K3 占位）。
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const KERNEL_DIRS = ['src/extension/core', 'src/shared'];

/** 平台耦合特征：域名、页面路径、state 结构键、流字段键、令牌参数。 */
export const FORBIDDEN: [string, RegExp][] = [
  ['平台域名', /xiaohongshu|xhscdn|xhslink/i],
  ['页面路径', /\/explore\/|\/discovery\/item|website-login|\/user\/profile/i],
  ['state 入口', /__INITIAL_STATE__/],
  ['state 路径', /noteDetailMap|currentNoteId|interact_info|display_title|\bnote_id\b/],
  ['流字段', /masterUrl|master_url|backupUrls|backup_urls|mediaV2|audio_stream|\bEF[4-7]\b|videoCodec|video_codec/],
  ['令牌参数', /xsec_?token|xsec_source|xsecToken/i],
];

function walk(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|js|mjs|json|html|css)$/.test(name)) out.push(p);
  }
  return out;
}

export function scanKernel(files: string[]): string[] {
  const hits: string[] = [];
  for (const f of files) {
    const lines = readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const [label, re] of FORBIDDEN) if (re.test(line)) hits.push(`${f.slice(ROOT.length + 1)}:${i + 1} [${label}] ${line.trim().slice(0, 80)}`);
    });
  }
  return hits;
}

describe('R-1 内核无平台耦合', () => {
  const files = KERNEL_DIRS.flatMap((d) => walk(join(ROOT, d)));
  it('内核目录非空（防止扫描空集假绿）', () => {
    expect(files.length).toBeGreaterThanOrEqual(2);
  });
  it('内核文件不含平台 URL / JSON 路径 / 选择器', () => {
    expect(scanKernel(files)).toEqual([]);
  });
  it('检测器本身有效：典型平台耦合写法都会被命中', () => {
    const samples = ['https://www.xiaohongshu.com/explore/x', 'state.note.noteDetailMap[id]', 'it.masterUrl', "'?xsec_token='", 'window.__INITIAL_STATE__', 'sns-video.xhscdn.com', 'EF4'];
    for (const s of samples) expect(FORBIDDEN.some(([, re]) => re.test(s)), s).toBe(true);
    expect(FORBIDDEN.some(([, re]) => re.test("platform: 'xhs'")), '平台 ID 不算耦合').toBe(false);
  });
});
