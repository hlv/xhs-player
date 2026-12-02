/*
 * player/controller.ts — 单槽播放控制器：T1 队列 + T1b 状态机 + 一个媒体元素（B1，WP-3）。
 * 与 DOM、平台解耦：媒体元素经 MediaPort 注入，解析经 Resolver 注入（实现在 xhs/resolve.ts，只走 X4）。
 * 规则：
 *  - 选流：仅音频开 → AAC 优先，无 AAC 退回 H.264；仅音频关 → H.264 优先，无 H.264 退回 AAC（B0 §④）。
 *  - 缓存未过期直接播；过期（expiresAt 已含 10 min 余量，N-08）→ 播放前按需重解析（单篇，X4 间隔 N-05）。
 *  - 媒体出错：先换备用地址；仍失败且本首未重解析过 → 重解析一次；再失败 → 跳过。连续 3 首失败 → 暂停（U-T1d 的 B1 最小版）。
 *  - 同一时刻只有一个解析在途；切歌即中止上一个（不排队成批，N-05）。
 *  - 预取（Expert 2026-12-01 批准）：播放中对其后 PREFETCH_LOOKAHEAD 首内第一首未缓存的发起后台解析，
 *    一次一篇、仍走 X4 间隔；前台要解析别的歌时中止后台预取（不让它占着间隔），同一首则复用其结果；熔断即停。
 *  - 自动跳过（自动换曲、下一首按钮、失败后）：坏歌（已删 / 无流 / 页面异常）本会话内跳过；
 *    下一首未就绪而其后 SKIP_SCAN 首内有已缓存的 → 先播已缓存的，未就绪的留到下一轮。点列表项播放不跳。
 *  - 高音质（默认开）：视频模式下 EF4 内嵌音轨仅 ≈ 56 kbps，若同篇有 AAC（≈ 194 kbps）则作为「伴随音轨」交给
 *    MediaPort.setSideAudio，由 UI 层静音视频、用独立音频元素跟随视频时钟播放（同步见 player/avsync.ts）。
 */
import { transition, type PlayerEvent, type PlayerState } from '../core/fsm';
import { Queue } from '../core/queue';
import type { NoteKey, ResolveError, Stream, StreamSet } from '../../shared/types';

export interface MediaPort {
  setSrc(url: string | null): void;
  play(): Promise<void>;
  pause(): void;
  currentTime: number;
  /** 伴随音轨（高音质）：urls 为主地址 + 备用；null 表示不用伴随音轨、用主流自带音轨。可选实现。 */
  setSideAudio?(urls: string[] | null): void;
}

export type ResolveOutcome = { ok: true; streams: StreamSet | null } | { ok: false; error: ResolveError; detail: string };

export interface Deps {
  media: MediaPort;
  /** 读缓存（未过期才返回）。 */
  getCached(key: NoteKey): Promise<StreamSet | null>;
  /** 按需重解析并写回缓存。signal 用于切歌时中止。 */
  resolve(key: NoteKey, signal: AbortSignal): Promise<ResolveOutcome>;
  invalidate(key: NoteKey): Promise<void>;
  onChange?(v: View): void;
}

export type View = {
  state: PlayerState;
  current: NoteKey | null;
  index: number;
  length: number;
  audioOnly: boolean;
  stream: Stream | null;
  /** 当前使用的伴随音轨（仅视频模式 + 高音质开 + 有 AAC 时非空）。 */
  sideAudio: Stream | null;
  hq: boolean;
  /** 正在后台预取的曲目。 */
  prefetching: NoteKey | null;
  message: string;
};

type Inflight = { p: Promise<ResolveOutcome>; ctl: AbortController; bg: boolean };

/** 预取窗口：当前之后的 2 首。 */
export const PREFETCH_LOOKAHEAD = 2;
/** 自动跳过时向后找已缓存曲目的范围。 */
export const SKIP_SCAN = 20;

/** 连续失败上限（U-T1d：防空转）。 */
export const MAX_CONSECUTIVE_FAILS = 3;

export function pickStream(set: StreamSet, audioOnly: boolean): Stream | null {
  const v = set.streams.find((s) => s.media === 'video' && s.codec === 'h264') ?? null;
  const a = set.streams.find((s) => s.media === 'audio' && s.codec === 'aac') ?? null;
  return audioOnly ? (a ?? v) : (v ?? a);
}

/** 高音质伴随音轨：主流是视频且同篇有 AAC 时取 AAC。 */
export function pickSideAudio(set: StreamSet, main: Stream | null, hq: boolean): Stream | null {
  if (!hq || main?.media !== 'video') return null;
  return set.streams.find((s) => s.media === 'audio' && s.codec === 'aac') ?? null;
}

export class PlayerController {
  readonly queue = new Queue<NoteKey>();
  private state: PlayerState = 'idle';
  private audioOnly = false;
  private stream: Stream | null = null;
  private side: Stream | null = null;
  private hq = true;
  private urls: string[] = [];
  private urlIdx = 0;
  private reResolved = false;
  private fails = 0;
  private message = '';
  private ctl: AbortController | null = null;
  private seq = 0;
  private bad = new Set<NoteKey>();
  private inflight = new Map<NoteKey, Inflight>();
  private pf: NoteKey | null = null;
  private pfStopped = false;

  constructor(private d: Deps) {}

  view(): View {
    return { state: this.state, current: this.queue.current(), index: this.queue.index, length: this.queue.length, audioOnly: this.audioOnly, stream: this.stream, sideAudio: this.side, hq: this.hq, prefetching: this.pf, message: this.message };
  }

  private emit() { this.d.onChange?.(this.view()); }

  private fire(e: PlayerEvent): boolean {
    const r = transition(this.state, e);
    this.state = r.state;
    return r.valid;
  }

  private say(m: string) { this.message = m; }

  /** 本会话判定为不可播放（自动跳过）。 */
  isBad(key: NoteKey): boolean { return this.bad.has(key); }

  /** 载入列表并从 startIdx 开始播放。 */
  async start(keys: NoteKey[], startIdx = 0): Promise<void> {
    this.queue.load(keys, startIdx);
    this.fails = 0;
    this.pfStopped = false;
    const k0 = this.queue.current();
    if (k0) this.bad.delete(k0); // 点名要播的给一次机会
    await this.playCurrent();
  }

  /** 列表被编辑（增删改序）：同步队列，不打断当前播放。 */
  sync(keys: NoteKey[]): void {
    this.queue.replaceItems(keys);
    if (!this.queue.length) this.stop();
    this.emit();
  }

  async next(): Promise<void> { if (await this.advance()) await this.playCurrent(); }
  async prev(): Promise<void> { if (this.queue.prev() !== null) await this.playCurrent(); }
  async jump(i: number): Promise<void> {
    const k = this.queue.jump(i);
    if (k !== null) { this.bad.delete(k); this.fails = 0; await this.playCurrent(); }
  }

  pause(): void {
    if (this.fire('pause')) this.d.media.pause();
    this.emit();
  }

  async resume(): Promise<void> {
    if (this.state === 'paused') {
      this.fire('play');
      this.emit();
      try { await this.d.media.play(); } catch { /* 浏览器拒绝自动播放：保持状态，等用户再点 */ }
    } else if (this.state === 'idle' || this.state === 'ended' || this.state === 'error') {
      this.fails = 0;
      await this.playCurrent();
    }
  }

  stop(): void {
    this.ctl?.abort();
    for (const e of this.inflight.values()) e.ctl.abort();
    this.fire('stop');
    this.clearMedia();
    this.emit();
  }

  /** 高音质开关：只换伴随音轨，不打断视频。 */
  async setHq(on: boolean): Promise<void> {
    if (this.hq === on) return;
    this.hq = on;
    const key = this.queue.current();
    const set = key && this.stream ? await this.d.getCached(key) : null;
    this.applySide(set);
    this.emit();
  }

  async setAudioOnly(on: boolean): Promise<void> {
    if (this.audioOnly === on) return;
    this.audioOnly = on;
    const key = this.queue.current();
    if (!key || this.state === 'idle') { this.emit(); return; }
    // 切换选流：同一首从当前位置继续
    const pos = this.d.media.currentTime;
    const wasPaused = this.state === 'paused';
    const set = await this.d.getCached(key);
    if (set) {
      const s = pickStream(set, on);
      if (s && s.url !== this.stream?.url) {
        this.useStream(s, set);
        this.d.media.currentTime = pos;
        if (!wasPaused) { this.fire('load'); this.fire('resolved'); await this.tryPlay(); }
      }
    }
    this.emit();
  }

  /* ---------- 媒体事件（由 UI 层转发） ---------- */

  onPlaying(): void {
    if (this.fire('canPlay')) { this.fails = 0; if (!this.keepMsg) this.say(''); this.keepMsg = false; }
    this.emit();
    void this.prefetch();
  }
  private keepMsg = false;
  onWaiting(): void { this.fire('waiting'); this.emit(); }

  async onEnded(): Promise<void> {
    if (!this.fire('ended')) return;
    this.emit();
    await this.next(); // repeat=all：末尾回到 0；带自动跳过
  }

  async onMediaError(): Promise<void> {
    const key = this.queue.current();
    if (!key) return;
    // 1) 备用地址
    if (this.urlIdx + 1 < this.urls.length) {
      this.urlIdx++;
      this.d.media.setSrc(this.urls[this.urlIdx] as string);
      await this.tryPlay();
      return;
    }
    // 2) 本首重解析一次（地址可能提前失效）
    if (!this.reResolved) {
      this.reResolved = true;
      await this.d.invalidate(key);
      await this.loadAndPlay(key, ++this.seq);
      return;
    }
    // 3) 跳过
    this.fire('mediaError');
    await this.failAndSkip('播放失败，已跳过');
  }

  /* ---------- 内部 ---------- */

  private async playCurrent(): Promise<void> {
    const key = this.queue.current();
    if (!key) return;
    this.reResolved = false;
    await this.loadAndPlay(key, ++this.seq);
  }

  private async loadAndPlay(key: NoteKey, seq: number): Promise<void> {
    this.ctl?.abort();
    const ctl = new AbortController();
    this.ctl = ctl;
    this.fire('load');
    if (this.fails === 0 && !this.keepMsg) this.say(''); // 跳过后的提示保留到下一首起播
    this.emit();
    let set = await this.d.getCached(key);
    if (!set) {
      // 先停掉上一首：重解析可能要排队等 N-05 间隔（≤ 60 s），否则旧曲继续播，像是「下一首没反应」
      this.d.media.setSrc(null);
      this.stream = null;
      if (this.side) { this.side = null; this.d.media.setSideAudio?.(null); }
      this.say('播放地址已过期，正在重新获取…');
      this.emit();
      // 后台预取别的歌：中止，别占着 X4 间隔；预取的正是这首：复用
      for (const [k2, e] of this.inflight) if (e.bg && k2 !== key) e.ctl.abort();
      const e = this.inflight.get(key) ?? this.startResolve(key, false);
      e.bg = false;
      this.ctl = e.ctl;
      ctl.abort();
      const r = await e.p;
      if (seq !== this.seq) return; // 已被切歌取代
      if (!r.ok || !r.streams) {
        this.noteFail(key, r);
        this.fire('resolveFail');
        const why = !r.ok ? (r.error === 'blocked' ? `暂停解析（${r.detail}）` : `解析失败（${r.error}）`) : '没有可播放的流';
        await this.failAndSkip(why);
        return;
      }
      set = r.streams;
      this.reResolved = true;
    }
    if (seq !== this.seq) return;
    const s = pickStream(set, this.audioOnly);
    if (!s) { this.fire('resolveFail'); await this.failAndSkip('没有可播放的流'); return; }
    this.useStream(s, set);
    this.fire('resolved');
    this.emit();
    await this.tryPlay();
  }

  private startResolve(key: NoteKey, bg: boolean): Inflight {
    const ctl = new AbortController();
    const p = this.d.resolve(key, ctl.signal).catch((err: unknown): ResolveOutcome => ({ ok: false, error: 'network', detail: err instanceof Error ? err.message : 'network' }));
    const e: Inflight = { p, ctl, bg };
    this.inflight.set(key, e);
    void p.then(() => { if (this.inflight.get(key) === e) this.inflight.delete(key); });
    return e;
  }

  /** 失败归类：坏歌进 bad（本会话跳过）；熔断 / 验证 / 登录 → 停止预取。 */
  private noteFail(key: NoteKey, r: ResolveOutcome) {
    if (r.ok) { if (!r.streams) this.bad.add(key); return; }
    if (r.detail === 'aborted') return;
    if (r.error === 'gone' || r.error === 'layout' || r.error === 'forbidden' || r.error === 'decode') this.bad.add(key);
    if (r.error === 'blocked' && r.detail !== 'rate-limited') this.pfStopped = true;
  }

  /** 后台预取：当前之后 PREFETCH_LOOKAHEAD 首内第一首未缓存、非坏歌的；一次一篇，完成后接着看下一首。 */
  private async prefetch(): Promise<void> {
    if (this.pfStopped || this.inflight.size || this.state !== 'playing') return;
    const list = this.queue.list;
    const n = list.length;
    const i0 = this.queue.index;
    for (let d = 1; d <= Math.min(PREFETCH_LOOKAHEAD, n - 1); d++) {
      const key = list[(i0 + d) % n] as NoteKey;
      if (this.bad.has(key) || (await this.d.getCached(key))) continue;
      if (this.inflight.size || this.state !== 'playing' || this.pfStopped) return;
      this.pf = key;
      this.emit();
      const r = await this.startResolve(key, true).p;
      this.pf = null;
      if (!(r.ok && r.streams)) this.noteFail(key, r);
      this.emit();
      if (!(!r.ok && r.detail === 'aborted')) void this.prefetch();
      return;
    }
  }

  /**
   * 自动跳过版的「下一首」：跳过坏歌；下一首未就绪而 SKIP_SCAN 内有已缓存的 → 先播已缓存的。
   * 全不就绪 → 播第一首非坏歌（照常等解析）。返回是否有歌可播。
   */
  private async advance(): Promise<boolean> {
    const list = this.queue.list;
    const n = list.length;
    if (!n) return false;
    const i0 = this.queue.index;
    let first = -1;
    let badSkipped = 0;
    for (let d = 1; d <= (n === 1 ? 1 : Math.min(SKIP_SCAN, n - 1)); d++) {
      const i = (i0 + d) % n;
      const key = list[i] as NoteKey;
      if (this.bad.has(key)) { if (first < 0) badSkipped++; continue; }
      if (first < 0) first = i;
      if (await this.d.getCached(key)) {
        const notReady = i === first ? 0 : (i - first + n) % n;
        if (badSkipped || notReady) {
          this.say([badSkipped ? `跳过 ${badSkipped} 首不可播放` : '', notReady ? `${notReady} 首地址未就绪，稍后轮到` : ''].filter(Boolean).join('；'));
          this.keepMsg = true;
        }
        this.queue.jump(i);
        return true;
      }
    }
    if (first < 0) { this.queue.next(); return true; } // 窗口内全是坏歌：退回普通下一首
    if (badSkipped) { this.say(`跳过 ${badSkipped} 首不可播放`); this.keepMsg = true; }
    this.queue.jump(first);
    return true;
  }

  private useStream(s: Stream, set: StreamSet) {
    this.stream = s;
    this.urls = [s.url, ...s.fallbackUrls];
    this.urlIdx = 0;
    this.d.media.setSrc(s.url);
    this.applySide(set);
  }

  private applySide(set: StreamSet | null) {
    const side = set ? pickSideAudio(set, this.stream, this.hq) : null;
    if (side?.url === this.side?.url) return;
    this.side = side;
    this.d.media.setSideAudio?.(side ? [side.url, ...side.fallbackUrls] : null);
  }

  private clearMedia() {
    this.d.media.setSrc(null);
    this.stream = null;
    if (this.side) { this.side = null; this.d.media.setSideAudio?.(null); }
  }

  private async tryPlay() {
    try { await this.d.media.play(); } catch { /* 错误经 onMediaError 处理；自动播放被拒时停在 buffering */ }
  }

  private async failAndSkip(why: string): Promise<void> {
    this.fails++;
    if (this.fails >= MAX_CONSECUTIVE_FAILS) {
      this.say(`连续 ${this.fails} 首失败，已暂停：${why}`);
      this.fire('stop');
      this.clearMedia();
      this.emit();
      return;
    }
    this.say(why);
    this.fire('skip');
    this.emit();
    if (await this.advance()) await this.playCurrent();
  }
}
