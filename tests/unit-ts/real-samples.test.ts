/*
 * L3 回放：B0 由 Expert 在本人会话中采集的真实样本（tests/fixtures/real/，gitignore；从 inputs/b0/ 原样复制）。
 * R-4：选流逻辑移植自探针，探针规则用非留出样本校准；留出集 = 在所有样本包里都标 holdout 的笔记，作独立验证。
 * 样本未就位时整组跳过（并在输出中可见），不会假绿。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractFromState, isPlatformMediaUrl, STREAM_MARGIN_MS, STREAM_TTL_MS } from '../../src/extension/xhs/adapter';
import { resolveNote } from '../../src/extension/xhs/resolve';
import type { X4State } from '../../src/extension/net/x4';

type Item = { sampleId: string; type: string; holdout: boolean; capturedAt: number; noteId?: string; noteKind?: string; hevcOnly?: boolean; data: { note?: unknown } };
const DIR = join(__dirname, '..', 'fixtures', 'real');
const files = existsSync(DIR) ? readdirSync(DIR).filter((f) => /^b0-samples-.*\.json$/.test(f)).sort() : [];

const byNote = new Map<string, { item: Item; holdoutEverywhere: boolean }>();
for (const f of files) {
  const d = JSON.parse(readFileSync(join(DIR, f), 'utf8')) as { items: Item[] };
  for (const it of d.items) {
    if (it.type !== 'note-state' || !it.noteId) continue;
    const prev = byNote.get(it.noteId);
    byNote.set(it.noteId, { item: it, holdoutEverywhere: (prev ? prev.holdoutEverywhere : true) && it.holdout }); // 后出现的样本包覆盖（更新的探针版本）
  }
}
const all = [...byNote.entries()];
const holdout = all.filter(([, v]) => v.holdoutEverywhere);

describe.skipIf(!all.length)(`真实样本回放（${all.length} 篇，留出 ${holdout.length} 篇）`, () => {
  it('样本量与 B0 报告一致（13 篇 note-state）', () => {
    expect(all.length).toBe(13);
  });

  for (const [noteId, { item, holdoutEverywhere }] of all) {
    it(`${holdoutEverywhere ? '[留出] ' : ''}${noteId.slice(0, 6)}…：NoteRef + H.264(EF4) https 流 + 过期 ≈ t − 10 min`, () => {
      const got = extractFromState({ note: item.data.note }, noteId, { sourceCtx: 'manual', now: item.capturedAt });
      expect(got).not.toBeNull();
      expect(got!.ref.noteId).toBe(noteId);
      expect(got!.ref.kind).toBe(item.noteKind);
      expect(got!.ref.title.length).toBeGreaterThan(0);
      expect(got!.ref.author.id).not.toBe('');
      const s = got!.streams;
      expect(s).not.toBeNull();
      const v = s!.streams.find((x) => x.media === 'video');
      if (item.hevcOnly) { expect(v).toBeUndefined(); return; }
      expect(v?.codec).toBe('h264');
      for (const x of s!.streams) { expect(x.url.startsWith('https://')).toBe(true); expect(isPlatformMediaUrl(x.url)).toBe(true); }
      expect(Math.min(v!.width ?? 1e9, v!.height ?? 1e9)).toBeLessThanOrEqual(1080);
      const ttl = s!.expiresAt + STREAM_MARGIN_MS - item.capturedAt;
      expect(Math.abs(ttl - STREAM_TTL_MS)).toBeLessThan(3600_000); // B0：t = 解析 + 84 h（N-08）
    });
  }

  it('仅音频：至少一部分样本带 AAC（B0：5/7）；全部 AAC 地址在白名单内', () => {
    const withAac = all.filter(([id, { item }]) => extractFromState({ note: item.data.note }, id, { sourceCtx: 'manual', now: 0 })?.streams?.streams.some((x) => x.codec === 'aac'));
    console.warn(`[real] AAC ${withAac.length}/${all.length}`);
    expect(withAac.length).toBeGreaterThan(0);
  });

  it('resolveNote 端到端代码路径（本地 mock fetch 返回包裹样本 state 的 HTML，不访问网络）', async () => {
    const [noteId, { item }] = (holdout[0] ?? all[0])!;
    const html = `<html><script>window.__INITIAL_STATE__=${JSON.stringify({ note: item.data.note })}</script></html>`;
    let st: X4State = { breaker: { open: false } };
    const urls: string[] = [];
    const r = await resolveNote({ noteId, xsecToken: 'TOKEN' }, 'link', {
      now: () => item.capturedAt,
      store: { get: async () => st, set: async (s) => { st = s; } },
      lock: { run: (fn) => fn() },
      fetchImpl: async (u) => { urls.push(u); return { status: 200, url: u, redirected: false, text: async () => html } as Response; },
    });
    expect(r.ok).toBe(true);
    expect(urls[0]).toContain(`/explore/${noteId}?xsec_token=TOKEN`);
    if (r.ok) { expect(r.ref.sourceCtx).toBe('link'); expect(r.ref.ctxToken).toBe('TOKEN'); expect(r.streams?.streams.length).toBeGreaterThan(0); }
  });
});
