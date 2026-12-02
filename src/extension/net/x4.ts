/*
 * net/x4.ts — C-X4a 唯一出口（R-2）+ C-X4b 熔断。扩展对平台的每一个请求都经 acquire()。
 *  - N-05（v6，IS-15）：只按需解析、禁止批量；任意两次平台请求间隔 ≥ 60 s；同一时刻至多一个请求在途（锁串行）。
 *  - N-58：验证页 / 登录页 → 熔断，冷却 4 h；两步解除（冷却满 + Expert 确认，见 resumeBreaker）。
 *  - 只放行笔记详情页 GET（白名单）；写请求另由 DNR 物理阻断（R-3）。
 * 状态（lastAt、breaker）持久化在 storage，扩展页与 SW 共享；跨标签页用 Web Locks 串行。
 * 不写日志：URL 带 xsec_token。
 */
import type { BreakerState } from '../../shared/types';
import { classifyNotePage, tripsBreaker, type PageClass } from '../xhs/classify';
import { isAllowedNotePageUrl } from '../xhs/adapter';

/** N-05：单篇间隔 ≥ 60 s。 */
export const MIN_GAP_MS = 60_000;
/** N-58：验证后冷却 4 h。 */
export const COOLDOWN_MS = 4 * 3600_000;

export type X4State = { lastAt?: number; breaker: BreakerState };
export interface X4Store { get(): Promise<X4State>; set(s: X4State): Promise<void> }
export interface X4Lock { run<T>(fn: () => Promise<T>): Promise<T> }

export type X4Deps = {
  store: X4Store;
  lock: X4Lock;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
};

export class BreakerOpenError extends Error {
  constructor(readonly breaker: BreakerState) { super('breaker-open'); }
}
export class RateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) { super('rate-limited'); }
}
export class NotAllowedError extends Error {
  constructor() { super('x4-url-not-allowed'); }
}

export type PageResult = { status: number; finalUrl: string; redirected: boolean; html: string; cls: PageClass };

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
  });
}

export function openBreaker(reason: string, now: number): BreakerState {
  return { open: true, at: now, until: now + COOLDOWN_MS, reason };
}

/** 熔断后冷却是否已满（解除的第一步）。 */
export function cooldownLeftMs(b: BreakerState, now: number): number {
  if (!b.open) return 0;
  return Math.max(0, (b.until ?? (b.at ?? now) + COOLDOWN_MS) - now);
}

export async function tripBreaker(deps: X4Deps, reason: string): Promise<BreakerState> {
  const now = (deps.now ?? Date.now)();
  const s = await deps.store.get();
  if (s.breaker.open) return s.breaker; // 已熔断：不刷新 until，避免反复触发无限延长
  const b = openBreaker(reason, now);
  await deps.store.set({ ...s, breaker: b });
  return b;
}

/** 解除的第二步：Expert 确认。冷却未满拒绝。 */
export async function resumeBreaker(deps: X4Deps): Promise<BreakerState> {
  const now = (deps.now ?? Date.now)();
  const s = await deps.store.get();
  const left = cooldownLeftMs(s.breaker, now);
  if (left > 0) throw new BreakerOpenError(s.breaker);
  const b: BreakerState = { open: false };
  await deps.store.set({ ...s, breaker: b });
  return b;
}

/**
 * 唯一出口。maxWaitMs：愿意排队等间隔的上限；超出抛 RateLimitedError（调用方提示，不排队成批）。
 * signal：被新请求取代时中止（等待期间中止不计请求）。
 */
export async function acquire(url: string, deps: X4Deps, opts: { maxWaitMs?: number; signal?: AbortSignal } = {}): Promise<PageResult> {
  if (!isAllowedNotePageUrl(url)) throw new NotAllowedError();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const doFetch = deps.fetchImpl ?? ((u: string, i: RequestInit) => fetch(u, i));
  return deps.lock.run(async () => {
    let s = await deps.store.get();
    if (s.breaker.open) throw new BreakerOpenError(s.breaker);
    const wait = s.lastAt === undefined ? 0 : s.lastAt + MIN_GAP_MS - now();
    if (wait > 0) {
      if (wait > (opts.maxWaitMs ?? 0)) throw new RateLimitedError(wait);
      await sleep(wait, opts.signal);
      s = await deps.store.get();
      if (s.breaker.open) throw new BreakerOpenError(s.breaker);
    }
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
    await deps.store.set({ ...s, lastAt: now() }); // 先记账再发：失败的请求同样计入间隔
    // 与探针 V1 同形（B0 实测 13/13）：GET、带会话 Cookie、跟随重定向、不走缓存。
    const r = await doFetch(url, { method: 'GET', credentials: 'include', redirect: 'follow', cache: 'no-store' });
    const html = await r.text();
    const res = { status: r.status, finalUrl: r.url || url, redirected: r.redirected, html };
    const cls = classifyNotePage(res);
    if (tripsBreaker(cls)) await tripBreaker(deps, cls === 'verify' ? 'verify-page' : 'login-page');
    return { ...res, cls };
  });
}

/* ---------- 浏览器默认实现（storage + Web Locks） ---------- */

const KEY = 'x4';

export function storageStore(area: { get(k: string): Promise<Record<string, unknown>>; set(o: Record<string, unknown>): Promise<void> }): X4Store {
  return {
    async get() {
      const v = (await area.get(KEY))[KEY] as X4State | undefined;
      return v && typeof v === 'object' && v.breaker ? v : { breaker: { open: false } };
    },
    async set(s) { await area.set({ [KEY]: s }); },
  };
}

export const webLock: X4Lock = {
  run: (fn) => navigator.locks.request('xhsplayer-x4', fn),
};
