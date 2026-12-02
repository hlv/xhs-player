/*
 * R-2：网络出口唯一。ESLint 规则之外再做一道文本闸门：除 net/x4.ts 外，
 * src/extension 与 src/shared 中不得出现 fetch( / XMLHttpRequest / sendBeacon / WebSocket。
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const EXIT = join('src', 'extension', 'net', 'x4.ts');
const NET_RE = /\bfetch\s*\(|XMLHttpRequest|sendBeacon|new\s+WebSocket|new\s+EventSource/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|js)$/.test(n) ? [p] : [];
  });
}

describe('R-2 单一出口', () => {
  it('只有 net/x4.ts 调用网络 API', () => {
    const hits: string[] = [];
    for (const f of [...walk(join(ROOT, 'src/extension')), ...walk(join(ROOT, 'src/shared'))]) {
      const rel = f.slice(ROOT.length + 1);
      if (rel === EXIT) continue;
      readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
        const code = l.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '');
        if (NET_RE.test(code)) hits.push(`${rel}:${i + 1} ${l.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });
  it('出口文件存在且导出 acquire', () => {
    expect(readFileSync(join(ROOT, EXIT), 'utf8')).toMatch(/export (async )?function acquire/);
  });
});
