// 高音质伴随音轨：同步策略（avsync）与控制器选轨（pickSideAudio / setSideAudio）。
import { describe, expect, it } from 'vitest';
import { SYNC_HARD_S, SYNC_MAX_NUDGE, syncStep } from '../../src/extension/player/avsync';
import { pickSideAudio, pickStream, PlayerController, type MediaPort } from '../../src/extension/player/controller';
import type { NoteKey, StreamSet } from '../../src/shared/types';

const set = (video = true, audio = true): StreamSet => ({
  resolvedAt: 0, expiresAt: 1e15,
  streams: [
    ...(video ? [{ url: 'https://v/0.mp4', fallbackUrls: [], codec: 'h264' as const, media: 'video' as const }] : []),
    ...(audio ? [{ url: 'https://a/0.m4a', fallbackUrls: ['https://b/0.m4a'], codec: 'aac' as const, media: 'audio' as const }] : []),
  ],
});

describe('syncStep', () => {
  it('死区内不动；超前减速、落后加速；限幅；超阈值直接定位', () => {
    expect(syncStep(0.02)).toEqual({ seek: false, rate: 1 });
    expect(syncStep(0.1).rate).toBeCloseTo(0.95);
    expect(syncStep(-0.1).rate).toBeCloseTo(1.05);
    expect(syncStep(0.5).rate).toBeCloseTo(1 - SYNC_MAX_NUDGE);
    expect(syncStep(SYNC_HARD_S + 0.01)).toEqual({ seek: true, rate: 1 });
    expect(syncStep(NaN).seek).toBe(true);
  });
});

describe('伴随音轨', () => {
  it('仅视频模式 + 高音质 + 有 AAC 才用', () => {
    const s = set();
    expect(pickSideAudio(s, pickStream(s, false), true)?.codec).toBe('aac');
    expect(pickSideAudio(s, pickStream(s, false), false)).toBeNull();
    expect(pickSideAudio(s, pickStream(s, true), true)).toBeNull(); // 主流已是 AAC
    const nv = set(true, false);
    expect(pickSideAudio(nv, pickStream(nv, false), true)).toBeNull();
  });

  it('控制器：起播下发伴随音轨（含备用），切仅音频 / 关高音质 / 停止时撤回', async () => {
    const sides: (string[] | null)[] = [];
    const media: MediaPort = { setSrc: () => {}, setSideAudio: (u) => { sides.push(u); }, play: async () => {}, pause: () => {}, currentTime: 0 };
    const k = 'xhs:n0' as NoteKey;
    const c = new PlayerController({ media, getCached: async () => set(), invalidate: async () => {}, resolve: async () => ({ ok: true, streams: set() }) });
    await c.start([k]);
    expect(sides.at(-1)).toEqual(['https://a/0.m4a', 'https://b/0.m4a']);
    expect(c.view().sideAudio?.codec).toBe('aac');
    c.onPlaying();
    await c.setAudioOnly(true);
    expect(sides.at(-1)).toBeNull();
    await c.setAudioOnly(false);
    expect(sides.at(-1)).toEqual(['https://a/0.m4a', 'https://b/0.m4a']);
    await c.setHq(false);
    expect(sides.at(-1)).toBeNull();
    await c.setHq(true);
    expect(c.view().sideAudio).not.toBeNull();
    c.stop();
    expect(sides.at(-1)).toBeNull();
    expect(c.view().sideAudio).toBeNull();
  });
});

describe('下一首需重解析', () => {
  it('先停掉上一首（setSrc(null) 且撤回伴随音轨），再等解析；解析复用播放中的预取', async () => {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const media: MediaPort = { setSrc: (u) => { log.push('src:' + u); }, setSideAudio: (u) => { log.push('side:' + (u ? 'on' : 'off')); }, play: async () => {}, pause: () => {}, currentTime: 0 };
    const k0 = 'xhs:n0' as NoteKey, k1 = 'xhs:n1' as NoteKey;
    const c = new PlayerController({ media, getCached: async (k) => (k === k0 ? set() : null), invalidate: async () => {},
      resolve: async () => { log.push('resolve'); await gate; return { ok: true, streams: set() }; } });
    await c.start([k0, k1]);
    c.onPlaying(); // 预取 k1（挂起）
    await new Promise((r) => setTimeout(r, 0));
    expect(log.at(-1)).toBe('resolve');
    log.length = 0;
    const p = c.next();
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toEqual(['src:null', 'side:off']); // 复用预取，不再发第二次
    expect(c.view().state).toBe('resolving');
    release();
    await p;
    expect(log.at(-1)).toBe('side:on');
  });
});
