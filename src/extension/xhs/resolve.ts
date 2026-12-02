/*
 * xhs/resolve.ts — 单篇按需解析（U-T2b 的 B1 最小版）：笔记页 HTML → NoteRef + StreamSet。
 * 请求只经 X4.acquire()（R-2）；失败分类为 ResolveError（Plan-Complete §5.1）。
 */
import type { NoteRef, ResolveError, StreamSet } from '../../shared/types';
import { acquire, BreakerOpenError, RateLimitedError, type X4Deps } from '../net/x4';
import { buildNoteUrl, extractFromState } from './adapter';
import { classifyMissingNote } from './classify';
import { parseInitialState } from './jsliteral';

export type ResolveOk = { ok: true; ref: NoteRef; streams: StreamSet | null };
export type ResolveFail = { ok: false; error: ResolveError; detail: string; retryAfterMs?: number };

export async function resolveNote(
  target: { noteId: string; xsecToken?: string; xsecSource?: string },
  sourceCtx: NoteRef['sourceCtx'],
  deps: X4Deps,
  opts: { maxWaitMs?: number; signal?: AbortSignal } = {},
): Promise<ResolveOk | ResolveFail> {
  const url = buildNoteUrl(target.noteId, target.xsecToken, target.xsecSource);
  let page;
  try {
    page = await acquire(url, deps, opts);
  } catch (e) {
    if (e instanceof BreakerOpenError) return { ok: false, error: 'blocked', detail: 'breaker-open' };
    if (e instanceof RateLimitedError) return { ok: false, error: 'blocked', detail: 'rate-limited', retryAfterMs: e.retryAfterMs };
    if (opts.signal?.aborted) return { ok: false, error: 'network', detail: 'aborted' };
    return { ok: false, error: 'network', detail: e instanceof Error ? e.message : 'network' };
  }
  switch (page.cls) {
    case 'verify': return { ok: false, error: 'blocked', detail: 'verify-page' };
    case 'login': return { ok: false, error: 'blocked', detail: 'login-page' };
    case 'gone': return { ok: false, error: 'gone', detail: 'gone' };
    case 'http': return { ok: false, error: page.status === 403 ? 'forbidden' : 'network', detail: 'http-' + page.status };
    case 'layout': return { ok: false, error: 'layout', detail: 'no-state' };
    case 'ok': break;
  }
  const parsed = parseInitialState(page.html);
  if (!parsed.ok) return { ok: false, error: 'layout', detail: parsed.error };
  const now = (deps.now ?? Date.now)();
  const ctx: Parameters<typeof extractFromState>[2] = { sourceCtx, now };
  if (target.xsecToken) ctx.xsecToken = target.xsecToken;
  if (target.xsecSource) ctx.xsecSource = target.xsecSource;
  const got = extractFromState(parsed.state, target.noteId, ctx);
  if (!got) { const m = classifyMissingNote(page.html); return { ok: false, error: m, detail: 'note-missing' }; }
  return { ok: true, ref: got.ref, streams: got.streams };
}
