// C-X4a 唯一出口 + C-X4b 熔断：N-05 间隔、N-58 冷却、白名单、请求形状。全部用注入的 fetch，不发真实请求。
import { describe, expect, it } from 'vitest';
import { acquire, BreakerOpenError, COOLDOWN_MS, MIN_GAP_MS, NotAllowedError, RateLimitedError, resumeBreaker, tripBreaker, type X4Deps, type X4State } from '../../src/extension/net/x4';

const NOTE = 'https://www.xiaohongshu.com/explore/0123456789abcdef01234567?xsec_token=T&xsec_source=pc_collect';
const STATE_HTML = '<html><script>window.__INITIAL_STATE__={"note":{}}</script></html>';

function harness(resp: Partial<{ status: number; url: string; redirected: boolean; body: string }> = {}) {
  let t = 1_000_000;
  let st: X4State = { breaker: { open: false } };
  const calls: { url: string; init: RequestInit }[] = [];
  let chain = Promise.resolve();
  const deps: X4Deps = {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    store: { get: async () => structuredClone(st), set: async (s) => { st = structuredClone(s); } },
    lock: { run: (fn) => { const p = chain.then(fn); chain = p.then(() => {}, () => {}); return p; } },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { status: resp.status ?? 200, url: resp.url ?? url, redirected: resp.redirected ?? false, text: async () => resp.body ?? STATE_HTML } as Response;
    },
  };
  return { deps, calls, advance: (ms: number) => { t += ms; }, state: () => st, now: () => t };
}

describe('X4.acquire', () => {
  it('请求形状 = 探针 V1：GET、credentials include、跟随重定向、no-store', async () => {
    const h = harness();
    const r = await acquire(NOTE, h.deps);
    expect(r.cls).toBe('ok');
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.init).toEqual({ method: 'GET', credentials: 'include', redirect: 'follow', cache: 'no-store' });
  });
  it('白名单：非笔记页、非 https、其他域名一律拒绝且不发出', async () => {
    const h = harness();
    for (const u of ['https://www.xiaohongshu.com/api/sns/web/v1/feed', 'http://www.xiaohongshu.com/explore/0123456789abcdef01234567', 'https://evil.example/explore/0123456789abcdef01234567', 'https://edith.xiaohongshu.com/explore/0123456789abcdef01234567']) {
      await expect(acquire(u, h.deps)).rejects.toBeInstanceOf(NotAllowedError);
    }
    expect(h.calls).toHaveLength(0);
  });
  it('N-05：间隔不足 60 s 且不愿等 → RateLimited，不发出；愿等 → 等满再发', async () => {
    const h = harness();
    await acquire(NOTE, h.deps);
    h.advance(10_000);
    const e = await acquire(NOTE, h.deps).catch((x) => x);
    expect(e).toBeInstanceOf(RateLimitedError);
    expect((e as RateLimitedError).retryAfterMs).toBe(MIN_GAP_MS - 10_000);
    expect(h.calls).toHaveLength(1);
    const t0 = h.now();
    await acquire(NOTE, h.deps, { maxWaitMs: 60_000 });
    expect(h.now() - t0).toBe(MIN_GAP_MS - 10_000);
    expect(h.calls).toHaveLength(2);
  });
  it('并发调用被锁串行：两次请求的发出时刻相差 ≥ 60 s', async () => {
    const h = harness();
    const at: number[] = [];
    const f = h.deps.fetchImpl!;
    h.deps.fetchImpl = async (u, i) => { at.push(h.now()); return f(u, i); };
    await Promise.all([acquire(NOTE, h.deps, { maxWaitMs: 120_000 }), acquire(NOTE, h.deps, { maxWaitMs: 120_000 })]);
    expect(at).toHaveLength(2);
    expect((at[1] as number) - (at[0] as number)).toBeGreaterThanOrEqual(MIN_GAP_MS);
  });
  it('验证页（重定向到 captcha）→ 熔断；之后一律 BreakerOpen 不发出', async () => {
    const h = harness({ url: 'https://www.xiaohongshu.com/website-login/captcha?redirectPath=x', redirected: true, body: '<html>安全验证</html>' });
    const r = await acquire(NOTE, h.deps);
    expect(r.cls).toBe('verify');
    expect(h.state().breaker).toMatchObject({ open: true, reason: 'verify-page', until: h.now() + COOLDOWN_MS });
    h.advance(MIN_GAP_MS);
    await expect(acquire(NOTE, h.deps, { maxWaitMs: 1e9 })).rejects.toBeInstanceOf(BreakerOpenError);
    expect(h.calls).toHaveLength(1);
  });
  it('登录页 → 熔断（B1 口径：V1 已实测可用，登录页 = 会话失效）', async () => {
    const h = harness({ url: 'https://www.xiaohongshu.com/website-login/login', redirected: true, body: '' });
    expect((await acquire(NOTE, h.deps)).cls).toBe('login');
    expect(h.state().breaker.reason).toBe('login-page');
  });
  it('461 状态码 → 熔断', async () => {
    const h = harness({ status: 461, body: '' });
    expect((await acquire(NOTE, h.deps)).cls).toBe('verify');
    expect(h.state().breaker.open).toBe(true);
  });
  it('中止：等待期间被取代 → 不发出', async () => {
    const h = harness();
    await acquire(NOTE, h.deps);
    const ac = new AbortController();
    h.deps.sleep = async () => { ac.abort(new Error('superseded')); throw new Error('superseded'); };
    await expect(acquire(NOTE, h.deps, { maxWaitMs: 60_000, signal: ac.signal })).rejects.toThrow('superseded');
    expect(h.calls).toHaveLength(1);
  });
});

describe('熔断解除（N-58 两步）', () => {
  it('冷却未满拒绝解除；满 4 h 后确认解除', async () => {
    const h = harness();
    await tripBreaker(h.deps, 'verify-page');
    h.advance(COOLDOWN_MS - 1);
    await expect(resumeBreaker(h.deps)).rejects.toBeInstanceOf(BreakerOpenError);
    h.advance(1);
    expect(await resumeBreaker(h.deps)).toEqual({ open: false });
    await expect(acquire(NOTE, h.deps)).resolves.toBeTruthy();
  });
  it('已熔断时再次触发不延长 until', async () => {
    const h = harness();
    const b1 = await tripBreaker(h.deps, 'verify-page');
    h.advance(1000);
    const b2 = await tripBreaker(h.deps, 'verify-page');
    expect(b2.until).toBe(b1.until);
  });
});
