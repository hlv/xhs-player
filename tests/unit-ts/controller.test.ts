// WP-3 单槽播放控制器（L4）：20 首列表循环、仅音频选流、过期重解析、出错兜底、连续失败暂停。
import { describe, expect, it } from 'vitest';
import { MAX_CONSECUTIVE_FAILS, pickStream, PlayerController, type Deps, type MediaPort, type ResolveOutcome } from '../../src/extension/player/controller';
import type { NoteKey, StreamSet } from '../../src/shared/types';

const k = (i: number) => `xhs:n${i}` as NoteKey;
const flush = () => new Promise((r) => setTimeout(r, 0));
const set = (i: number, opts: { video?: boolean; audio?: boolean; backups?: number } = {}): StreamSet => ({
  resolvedAt: 0, expiresAt: 1e15,
  streams: [
    ...(opts.video === false ? [] : [{ url: `https://v/${i}.mp4`, fallbackUrls: Array.from({ length: opts.backups ?? 0 }, (_, j) => `https://b${j}/${i}.mp4`), codec: 'h264' as const, media: 'video' as const }]),
    ...(opts.audio === false ? [] : [{ url: `https://a/${i}.m4a`, fallbackUrls: [], codec: 'aac' as const, media: 'audio' as const }]),
  ],
});

function harness(n: number, over: Partial<Deps> = {}) {
  const srcs: (string | null)[] = [];
  const media: MediaPort & { t: number } = { t: 0, setSrc: (u) => { srcs.push(u); }, play: async () => {}, pause: () => {}, get currentTime() { return this.t; }, set currentTime(v) { this.t = v; } };
  const cache = new Map<NoteKey, StreamSet>(Array.from({ length: n }, (_, i) => [k(i), set(i)]));
  const resolves: NoteKey[] = [];
  const deps: Deps = {
    media,
    getCached: async (key) => cache.get(key) ?? null,
    invalidate: async (key) => { cache.delete(key); },
    resolve: async (key): Promise<ResolveOutcome> => { resolves.push(key); const i = +key.slice(5); cache.set(key, set(i)); return { ok: true, streams: set(i) }; },
    ...over,
  };
  const c = new PlayerController(deps);
  return { c, srcs, cache, resolves, media };
}

describe('PlayerController', () => {
  it('手工列表 20 首列表循环：连续 ended 走完一轮回到第 1 首，0 次解析请求（全部命中缓存）', async () => {
    const h = harness(20);
    await h.c.start(Array.from({ length: 20 }, (_, i) => k(i)));
    const order: (NoteKey | null)[] = [];
    for (let i = 0; i < 41; i++) {
      h.c.onPlaying();
      expect(h.c.view().state).toBe('playing');
      order.push(h.c.view().current);
      await h.c.onEnded();
    }
    expect(order.slice(0, 20)).toEqual(Array.from({ length: 20 }, (_, i) => k(i)));
    expect(order.slice(20, 40)).toEqual(order.slice(0, 20));
    expect(order[40]).toBe(k(0));
    expect(h.resolves).toEqual([]);
  });
  it('仅音频：AAC 优先、无 AAC 退回 H.264；关闭时 H.264 优先、无 H.264 退回 AAC', () => {
    expect(pickStream(set(1), true)?.codec).toBe('aac');
    expect(pickStream(set(1, { audio: false }), true)?.codec).toBe('h264');
    expect(pickStream(set(1), false)?.codec).toBe('h264');
    expect(pickStream(set(1, { video: false }), false)?.codec).toBe('aac');
  });
  it('播放中切换仅音频：换源并保持位置', async () => {
    const h = harness(2);
    await h.c.start([k(0), k(1)]);
    h.c.onPlaying();
    h.media.t = 42;
    await h.c.setAudioOnly(true);
    expect(h.srcs.at(-1)).toBe('https://a/0.m4a');
    expect(h.media.t).toBe(42);
    expect(h.c.view().audioOnly).toBe(true);
  });
  it('缓存过期 → 播放前按需重解析一次', async () => {
    const h = harness(3);
    h.cache.delete(k(1));
    await h.c.start([k(0), k(1), k(2)]);
    expect(h.resolves).toEqual([]);
    h.c.onPlaying(); // 播放中预取下一首（k1 过期）
    await flush();
    expect(h.resolves).toEqual([k(1)]);
    await h.c.onEnded();
    expect(h.resolves).toEqual([k(1)]); // 换曲时已就绪，不再解析
    expect(h.srcs.at(-1)).toBe('https://v/1.mp4');
  });
  it('媒体出错：先换备用地址 → 再重解析一次 → 再失败跳过', async () => {
    const h = harness(2);
    h.cache.set(k(0), set(0, { backups: 1 }));
    await h.c.start([k(0), k(1)]);
    await h.c.onMediaError();
    expect(h.srcs.at(-1)).toBe('https://b0/0.mp4');
    await h.c.onMediaError();
    expect(h.resolves).toEqual([k(0)]);
    expect(h.srcs.at(-1)).toBe('https://v/0.mp4');
    await h.c.onMediaError();
    expect(h.c.view().current).toBe(k(1));
    expect(h.c.view().message).toContain('跳过');
  });
  it(`连续 ${MAX_CONSECUTIVE_FAILS} 首解析失败 → 暂停（防空转），不再发起解析`, async () => {
    const h = harness(0, { resolve: async () => { calls++; return { ok: false, error: 'blocked', detail: 'breaker-open' }; } });
    let calls = 0;
    await h.c.start([k(0), k(1), k(2), k(3), k(4)]);
    expect(calls).toBe(MAX_CONSECUTIVE_FAILS);
    expect(h.c.view().state).toBe('idle');
    expect(h.c.view().message).toContain('已暂停');
  });
  it('熔断时：已缓存的照播，未缓存的跳过', async () => {
    const h = harness(3, { resolve: async () => ({ ok: false, error: 'blocked', detail: 'breaker-open' }) });
    h.cache.delete(k(1));
    await h.c.start([k(0), k(1), k(2)]);
    h.c.onPlaying();
    await h.c.onEnded();
    expect(h.c.view().current).toBe(k(2));
    expect(h.srcs.at(-1)).toBe('https://v/2.mp4');
  });
  it('列表编辑同步：删除正在播的，下一首是它后面那首', async () => {
    const h = harness(4);
    await h.c.start([k(0), k(1), k(2), k(3)], 1);
    h.c.sync([k(0), k(2), k(3)]);
    h.c.onPlaying();
    await h.c.onEnded();
    expect(h.c.view().current).toBe(k(2));
  });
  it('暂停 / 继续 / 上一首', async () => {
    const h = harness(3);
    await h.c.start([k(0), k(1), k(2)]);
    h.c.onPlaying();
    h.c.pause();
    expect(h.c.view().state).toBe('paused');
    await h.c.resume();
    expect(h.c.view().state).toBe('playing');
    await h.c.prev();
    expect(h.c.view().current).toBe(k(2));
  });
});

describe('预取 + 自动跳过', () => {
  it('预取只取窗口内第一首未缓存的，一次一篇，完成后接着取下一首；窗口外不取', async () => {
    const h = harness(6);
    for (const i of [1, 2, 4]) h.cache.delete(k(i));
    await h.c.start([0, 1, 2, 3, 4, 5].map(k));
    h.c.onPlaying();
    await flush(); await flush();
    expect(h.resolves).toEqual([k(1), k(2)]); // PREFETCH_LOOKAHEAD = 2：k4 不在窗口内
  });
  it('下一首未就绪 → 先播其后已缓存的，并提示；未就绪的不丢', async () => {
    let gate!: () => void;
    const h = harness(4, { resolve: () => new Promise<ResolveOutcome>((r) => { gate = () => r({ ok: true, streams: set(1) }); }) });
    h.cache.delete(k(1));
    await h.c.start([0, 1, 2, 3].map(k));
    h.c.onPlaying(); // 预取 k1，挂起
    await flush();
    await h.c.onEnded();
    expect(h.c.view().current).toBe(k(2));
    expect(h.c.view().message).toContain('未就绪');
    gate();
  });
  it('坏歌（已删除）本会话跳过；点名播放给一次机会', async () => {
    const h = harness(3, { resolve: async (key) => { h.resolves.push(key); return { ok: false, error: 'gone', detail: 'gone' }; } });
    h.cache.delete(k(1));
    await h.c.start([0, 1, 2].map(k));
    h.c.onPlaying();
    await flush();
    expect(h.c.isBad(k(1))).toBe(true);
    await h.c.onEnded();
    expect(h.c.view().current).toBe(k(2));
    expect(h.c.view().message).toContain('跳过 1 首不可播放');
    await h.c.jump(1);
    expect(h.resolves.filter((x) => x === k(1))).toHaveLength(2);
  });
  it('前台点了别的过期歌 → 中止后台预取；点的正是预取中的 → 复用，不重复请求', async () => {
    const signals: AbortSignal[] = [];
    const pending: ((o: ResolveOutcome) => void)[] = [];
    const h = harness(4, { resolve: (key, sig) => { h.resolves.push(key); signals.push(sig); return new Promise((r) => pending.push(r)); } });
    h.cache.delete(k(1)); h.cache.delete(k(3));
    await h.c.start([0, 1, 2, 3].map(k));
    h.c.onPlaying();
    await flush();
    expect(h.resolves).toEqual([k(1)]);
    const p = h.c.jump(3);
    await flush();
    expect(signals[0]?.aborted).toBe(true);
    expect(h.resolves).toEqual([k(1), k(3)]);
    pending[1]?.({ ok: true, streams: set(3) });
    await p;
    // 复用：k1 再次预取中时点 k1
    pending[0]?.({ ok: false, error: 'network', detail: 'aborted' }); // 被中止的那次结束
    await flush();
    h.c.onPlaying();
    await flush();
    expect(h.resolves.at(-1)).toBe(k(1));
    const before = h.resolves.length;
    const q = h.c.jump(1);
    await flush();
    expect(h.resolves.length).toBe(before);
    pending.at(-1)?.({ ok: true, streams: set(1) });
    await q;
    expect(h.srcs.at(-1)).toBe('https://v/1.mp4');
  });
  it('熔断 → 停止预取', async () => {
    const h = harness(4, { resolve: async (key) => { h.resolves.push(key); return { ok: false, error: 'blocked', detail: 'breaker-open' }; } });
    h.cache.delete(k(1)); h.cache.delete(k(3));
    await h.c.start([0, 1, 2, 3].map(k));
    h.c.onPlaying();
    await flush(); await flush();
    expect(h.resolves).toEqual([k(1)]);
    await h.c.onEnded(); // → k2（k1 未就绪跳过）
    h.c.onPlaying();
    await flush();
    expect(h.resolves).toEqual([k(1)]); // k3 不再预取
  });
});
