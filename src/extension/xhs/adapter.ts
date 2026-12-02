/*
 * xhs/adapter.ts — 平台适配层（K3 规则的 B1 占位；B5′ 再抽成内置规则文件）。
 * 平台 URL、state 路径、流字段名只允许出现在 src/extension/xhs/（R-1）。
 * 选流与过期逻辑移植自探针 src/probe/lib/state.js（B0 真实样本校准，IS-14）：
 *  - 视频只选 EF4（= H.264，8/8 avc1）；层内按短边 ≤ 1080 取最大；EF5（HEVC）不进默认选流。
 *  - 仅音频：mediaV2.audio_stream.AAC，default_stream 优先，其次码率最高（实测同篇 3 档 ≈ 97/130/194 kbps，
 *    且 3 档都标 default；原「取最低」导致仅音频只有 97 kbps）。视频模式的 EF4 内嵌音轨实测仅 ≈ 56 kbps。
 *  - 地址一律改写为 https（http 在扩展页 0/3），不加 Referer。
 *  - 过期：query 参数 t 为十六进制 Unix 秒 = 解析 + 84 h（N-08）；缓存到过期前 10 min。
 */
import { noteKey, type NoteKind, type NoteRef, type Stream, type StreamSet } from '../../shared/types';

/* ---------- 常量（数字标 N 号，R-6） ---------- */

/** N-08：流地址 TTL 84 h（B0 实测 t = 解析 + 84 h）。t 缺失时的兜底。 */
export const STREAM_TTL_MS = 84 * 3600_000;
/** N-08：缓存余量 10 min——到期前 10 min 即视为过期，播放前按需重解析。 */
export const STREAM_MARGIN_MS = 10 * 60_000;
/** 选流短边上限（IS-14：竖屏 720×1280 视为 720p）。 */
export const MAX_SHORT_SIDE = 1080;

export const ORIGIN = 'https://www.xiaohongshu.com';
const NOTE_PATH_RE = /^\/(?:explore|discovery\/item)\/([0-9a-zA-Z]{16,32})\/?$/;
const NOTE_HOST_RE = /^(?:www\.)?xiaohongshu\.com$/i;

/* ---------- 链接 ---------- */

export type NoteLink = { noteId: string; xsecToken?: string; xsecSource?: string };

/** 笔记详情页路径 → noteId；非笔记页返回 null。 */
export function noteIdFromPath(pathname: string): string | null {
  const m = NOTE_PATH_RE.exec(pathname);
  return m ? (m[1] as string) : null;
}

/**
 * 粘贴文本 → 笔记链接。接受整段分享文案（取第一个 xiaohongshu.com 链接）。
 * 短链（xhslink.com）需要跟随重定向，B1 不支持（避免额外请求），返回 null 由调用方提示。
 */
export function parseNoteLink(text: string): NoteLink | null {
  const m = /https?:\/\/[^\s"'<>，。]+/i.exec(text.trim());
  let u: URL;
  try { u = new URL(m ? m[0] : text.trim()); } catch { return null; }
  if (!NOTE_HOST_RE.test(u.hostname)) return null;
  const noteId = noteIdFromPath(u.pathname);
  if (!noteId) return null;
  const out: NoteLink = { noteId };
  const t = u.searchParams.get('xsec_token');
  const s = u.searchParams.get('xsec_source');
  if (t) out.xsecToken = t;
  if (s) out.xsecSource = s;
  return out;
}

/** 笔记页 URL（探针 V1 同形，已实测）：/explore/<id>?xsec_token=…&xsec_source=… */
export function buildNoteUrl(noteId: string, xsecToken?: string, xsecSource?: string): string {
  const base = ORIGIN + '/explore/' + encodeURIComponent(noteId);
  if (!xsecToken) return base;
  return base + '?xsec_token=' + encodeURIComponent(xsecToken) + '&xsec_source=' + encodeURIComponent(xsecSource || 'pc_collect');
}

/** 只放行笔记详情页 GET（X4 出口白名单）。 */
export function isAllowedNotePageUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'www.xiaohongshu.com' && noteIdFromPath(u.pathname) !== null;
  } catch {
    return false;
  }
}

/* ---------- state → note ---------- */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : undefined);
const urls = (v: unknown) => (Array.isArray(v) ? v.filter((u): u is string => typeof u === 'string' && !!u) : []);

function deepFindNote(v: unknown, noteId: string, depth: number): Obj | null {
  if (depth < 0 || v === null || typeof v !== 'object') return null;
  if (isObj(v) && (v.noteId === noteId || v.note_id === noteId) && (v.video || v.imageList || v.type || v.title)) return v;
  for (const k of Object.keys(v as Obj)) {
    const r = deepFindNote((v as Obj)[k], noteId, depth - 1);
    if (r) return r;
  }
  return null;
}

/** state.note.noteDetailMap[noteId].note；不中则有界深搜（探针 findNote 同口径）。 */
export function findNote(state: unknown, noteId: string): Obj | null {
  const noteSlice = isObj(state) ? state.note : undefined;
  const map = isObj(noteSlice) ? noteSlice.noteDetailMap : undefined;
  if (isObj(map)) {
    const e = map[noteId];
    if (isObj(e) && isObj(e.note) && Object.keys(e.note).length) return e.note;
  }
  return deepFindNote(state, noteId, 7);
}

export function noteKind(note: Obj): NoteKind {
  if (note.type === 'video' || isObj(note.video)) return 'video';
  if (note.type === 'normal' || Array.isArray(note.imageList)) return 'image';
  return 'unknown';
}

/* ---------- 流 ---------- */

export const httpsVariant = (u: string) => u.replace(/^http:\/\//i, 'https://');
const urlKey = (u: string) => u.replace(/^https?:/i, '');

type RawVideo = { url: string; backups: string[]; label: string; format?: string; width?: number; height?: number; bitrate?: number; durationMs?: number };
type RawAudio = { url: string; backups: string[]; bitrate?: number; durationMs?: number; isDefault: boolean };

function parseMediaV2(video: Obj): Obj | null {
  let m: unknown = video.mediaV2;
  if (typeof m === 'string') { try { m = JSON.parse(m); } catch { return null; } }
  return isObj(m) ? m : null;
}

function pushVideo(out: RawVideo[], seen: Set<string>, key: string, it: unknown, camel: boolean): void {
  if (!isObj(it)) return;
  const backups = urls(camel ? it.backupUrls : it.backup_urls);
  const url = str(camel ? it.masterUrl : it.master_url) ?? backups[0];
  if (!url || seen.has(urlKey(url))) return;
  seen.add(urlKey(url));
  out.push({
    url, backups,
    label: key,
    format: str(it.format)?.toLowerCase(),
    width: num(it.width), height: num(it.height),
    bitrate: num(camel ? it.videoBitrate : it.video_bitrate) ?? num(camel ? it.avgBitrate : it.avg_bitrate),
    durationMs: num(it.duration),
  });
}

/** media.stream.* 与 mediaV2.stream.*，按 URL（忽略协议）去重，media 优先。 */
export function extractVideoStreams(note: Obj): RawVideo[] {
  const video = note.video;
  if (!isObj(video)) return [];
  const out: RawVideo[] = [];
  const seen = new Set<string>();
  const media = video.media;
  const stream = isObj(media) ? media.stream : undefined;
  if (isObj(stream)) for (const k of Object.keys(stream)) { const a = stream[k]; if (Array.isArray(a)) a.forEach((it) => pushVideo(out, seen, k, it, true)); }
  const m2 = parseMediaV2(video);
  const s2 = m2?.stream;
  if (isObj(s2)) for (const k of Object.keys(s2)) { const a = s2[k]; if (Array.isArray(a)) a.forEach((it) => pushVideo(out, seen, k, it, false)); }
  return out;
}

/** mediaV2.audio_stream.*（实测键 AAC，5/7 篇有）。 */
export function extractAudioStreams(note: Obj): RawAudio[] {
  const video = note.video;
  if (!isObj(video)) return [];
  const as = parseMediaV2(video)?.audio_stream;
  if (!isObj(as)) return [];
  const out: RawAudio[] = [];
  const seen = new Set<string>();
  for (const k of Object.keys(as)) {
    const arr = as[k];
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      if (!isObj(it)) continue;
      const backups = urls(it.backup_urls);
      const url = str(it.master_url) ?? backups[0];
      if (!url || seen.has(urlKey(url))) continue;
      seen.add(urlKey(url));
      out.push({ url, backups, bitrate: num(it.audio_bitrate) ?? num(it.avg_bitrate), durationMs: num(it.audio_duration), isDefault: it.default_stream === 1 || it.default_stream === true });
    }
  }
  return out;
}

export function shortSide(s: { width?: number; height?: number }): number {
  if (s.width !== undefined && s.height !== undefined) return Math.min(s.width, s.height);
  return s.width ?? s.height ?? 0;
}

/** 只取 H.264：EF4+mp4 → EF4 → 旧 h264；层内取短边 ≤ 上限的最大者，全部超限取最小者。 */
const TIERS: ((s: RawVideo) => boolean)[] = [
  (s) => s.label === 'EF4' && s.format === 'mp4',
  (s) => s.label === 'EF4',
  (s) => s.label === 'h264',
];
export function selectVideo(streams: RawVideo[], maxShort = MAX_SHORT_SIDE): RawVideo | null {
  for (const tier of TIERS) {
    const c = streams.filter(tier);
    if (!c.length) continue;
    const under = c.filter((s) => shortSide(s) <= maxShort).sort((a, b) => shortSide(b) - shortSide(a));
    return under[0] ?? c.slice().sort((a, b) => shortSide(a) - shortSide(b))[0] ?? null;
  }
  return null;
}

export function selectAudio(audios: RawAudio[]): RawAudio | null {
  const d = audios.filter((a) => a.isDefault);
  const pool = d.length ? d : audios;
  return pool.slice().sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0] ?? null;
}

/** query t = 十六进制 Unix 秒（2020–2100 之外视为无效）。返回毫秒或 null。 */
export function streamExpiry(url: string): number | null {
  const m = /[?&]t=([0-9a-fA-F]{6,12})(?:&|#|$)/.exec(url);
  if (!m) return null;
  const sec = parseInt(m[1] as string, 16);
  return sec > 1577836800 && sec < 4102444800 ? sec * 1000 : null;
}

/** 媒体地址白名单：https + *.xhscdn.com（防止页面伪造的 state 把任意地址塞进播放器）。 */
export function isPlatformMediaUrl(u: string): boolean {
  try { const x = new URL(u); return x.protocol === 'https:' && /(^|\.)xhscdn\.com$/i.test(x.hostname); } catch { return false; }
}

/** 选中的视频（EF4）+ 音频（AAC）→ StreamSet；都没有返回 null。 */
export function toStreamSet(note: Obj, now: number): StreamSet | null {
  const streams: Stream[] = [];
  const v = selectVideo(extractVideoStreams(note));
  if (v) streams.push({ url: httpsVariant(v.url), fallbackUrls: v.backups.map(httpsVariant), codec: 'h264', media: 'video', width: v.width, height: v.height, bitrate: v.bitrate, durationMs: v.durationMs });
  const a = selectAudio(extractAudioStreams(note));
  if (a) streams.push({ url: httpsVariant(a.url), fallbackUrls: a.backups.map(httpsVariant), codec: 'aac', media: 'audio', bitrate: a.bitrate, durationMs: a.durationMs });
  for (const st of streams) st.fallbackUrls = st.fallbackUrls.filter(isPlatformMediaUrl);
  const ok = streams.filter((st) => isPlatformMediaUrl(st.url));
  streams.length = 0;
  streams.push(...ok);
  if (!streams.length) return null;
  const exp = streams.map((s) => streamExpiry(s.url)).filter((x): x is number => x !== null);
  const hard = exp.length ? Math.min(...exp) : now + STREAM_TTL_MS;
  return { streams, resolvedAt: now, expiresAt: hard - STREAM_MARGIN_MS };
}

/** 有视频流但无 H.264（EF4）：视频模式不可播（B0 §④）。 */
export function isHevcOnly(note: Obj): boolean {
  const s = extractVideoStreams(note);
  return s.length > 0 && !s.some((x) => x.label === 'EF4' || x.label === 'h264');
}

/* ---------- 封面 ---------- */

/** 无签名图片源（Expert 2026-12-01 浏览器实测：https://sns-img-qc.xhscdn.com/<fileId> 可直接显示）。 */
export const STABLE_IMG_ORIGIN = 'https://sns-img-qc.xhscdn.com';
const FILE_ID_RE = /^[0-9a-zA-Z_-]{16,}$/;

/**
 * 封面地址 → 不过期的形式。笔记 state 里的封面是时间签名地址
 * （sns-webpic-qc.xhscdn.com/<yyyymmddHHMM>/<sig>/<fileId>!<样式>），数天后失效、列表缩略图变灰；
 * 取出 fileId（可带 spectrum/ 等前缀目录）拼无签名地址。认不出的原样返回（https 化）。
 */
export function stableCoverUrl(u: string, fileId?: string): string {
  if (fileId && FILE_ID_RE.test(fileId)) return `${STABLE_IMG_ORIGIN}/${fileId}`;
  let x: URL;
  try { x = new URL(httpsVariant(u)); } catch { return u; }
  if (!/(^|\.)xhscdn\.com$/i.test(x.hostname)) return httpsVariant(u);
  const segs = x.pathname.split('/').filter(Boolean);
  // 签名形：/<12 位时间>/<32 位 hex 签名>/<路径…>
  const rest = segs.length >= 3 && /^\d{12}$/.test(segs[0] as string) && /^[0-9a-f]{32}$/i.test(segs[1] as string) ? segs.slice(2) : segs;
  const path = rest.join('/').split('!')[0] as string;
  const last = path.split('/').pop() ?? '';
  return FILE_ID_RE.test(last) ? `${STABLE_IMG_ORIGIN}/${path}` : x.href;
}

/* ---------- note → NoteRef ---------- */

export function toNoteRef(note: Obj, noteId: string, ctx: { xsecToken?: string; xsecSource?: string; sourceCtx: NoteRef['sourceCtx']; now: number }): NoteRef {
  const user = isObj(note.user) ? note.user : {};
  const imgs = Array.isArray(note.imageList) ? note.imageList : [];
  const first = imgs[0];
  const rawCover = isObj(first) ? str(first.urlDefault) ?? str(first.url) : undefined;
  const cover = rawCover ? stableCoverUrl(rawCover, isObj(first) ? str(first.fileId) : undefined) : undefined;
  const title = str(note.title) ?? (typeof note.desc === 'string' ? note.desc.slice(0, 40) : '') ?? '';
  const v = selectVideo(extractVideoStreams(note));
  const ref: NoteRef = {
    platform: 'xhs',
    noteId,
    kind: noteKind(note),
    title: title || '(无标题)',
    author: { id: str(user.userId) ?? str(user.user_id) ?? '', name: str(user.nickname) ?? str(user.nickName) ?? '' },
    capturedAt: ctx.now,
    sourceCtx: ctx.sourceCtx,
  };
  const tok = ctx.xsecToken ?? str(note.xsecToken);
  if (tok) ref.ctxToken = tok;
  if (ctx.xsecSource) ref.ctxSource = ctx.xsecSource;
  if (cover) ref.cover = cover;
  if (v?.durationMs) ref.durationMs = v.durationMs;
  return ref;
}

/** 一步：state + noteId → NoteRef + StreamSet。找不到笔记返回 null（调用方判 gone/layout）。 */
export function extractFromState(state: unknown, noteId: string, ctx: Parameters<typeof toNoteRef>[2]): { ref: NoteRef; streams: StreamSet | null; key: string } | null {
  const note = findNote(state, noteId);
  if (!note) return null;
  return { ref: toNoteRef(note, noteId, ctx), streams: toStreamSet(note, ctx.now), key: noteKey('xhs', noteId) };
}

/* ---------- 页面内实时 state（C-I2a：只读当前页面已有数据，不发请求） ---------- */

export const STATE_GLOBAL = '__INITIAL_STATE__';
/** MAIN ↔ isolated 私有事件名（字符串 detail 可跨 world；不用 postMessage，避免页面监听器看到）。 */
export const PAGE_EVT_REQ = '__xhsPlayer:req';
export const PAGE_EVT_RES = '__xhsPlayer:res';

/** 在 MAIN world 调用：从页面全局 state 取当前笔记并序列化。取不到返回 null。 */
export function pickNoteJsonFromWindow(win: unknown, noteId: string): string | null {
  const st = isObj(win) || typeof win === 'object' ? (win as Record<string, unknown>)[STATE_GLOBAL] : undefined;
  if (!st) return null;
  const note = findNote(st, noteId);
  if (!note) return null;
  try { return JSON.stringify(note); } catch { return null; }
}
