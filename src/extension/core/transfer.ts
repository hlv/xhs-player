/*
 * core/transfer.ts — 列表导出 / 导入（C-E5a，Plan-Complete §5.3 v5）。界面只按单个列表导出（自留备份或分享给朋友）；
 *   格式本身允许一个文件装多个列表，为将来的「全部备份」留口。
 *  - 导出：所选列表 + 被引用的笔记 + 尚未过期的播放地址。
 *    含 ctxToken：它就是平台分享链接里的那个参数，带上它等于把分享链接发给对方；
 *    不带的话对方多半无法打开笔记页（Expert 2026-12-02 决定，覆盖 §5.3 v4 的「不含 ctxToken」）。
 *  - 导入：总是新建列表（同名且内容相同则跳过，便于重复导入同一个文件）；
 *    笔记已存在时不覆盖本机数据，只补空字段；播放地址取更晚过期的一份。
 *  - 导入的文件不可信：结构用 zod 校验，地址类字段（封面、流）交给调用方注入的 acceptUrl 判定（平台白名单在适配层）。
 * 平台无关（R-1）。
 */
import { z } from 'zod';
import { NoteRef, StreamSet, noteKey, type NoteKey } from '../../shared/types';
import type { NoteRow, PlaylistRow, StreamRow } from './db';
import type { Library } from './library';
import { rankAfter } from './rank';

export const EXPORT_FORMAT = 'xhsplayer-export';
export const EXPORT_SCHEMA = 1;
/** 单个文件上限（防止误选大文件卡死页面）。 */
export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

const ExportPlaylist = z.object({ name: z.string().trim().min(1).max(200), items: z.array(z.string().max(200)).max(100_000) });
const ExportNote = NoteRef.extend({ noteId: z.string().min(1).max(100) });
const ExportStream = z.object({ noteKey: z.string().max(200), set: StreamSet });
export const ExportFile = z.object({
  format: z.literal(EXPORT_FORMAT),
  schema: z.literal(EXPORT_SCHEMA),
  exportedAt: z.number(),
  notice: z.string().optional(),
  playlists: z.array(ExportPlaylist).max(10_000),
  noteRefs: z.array(ExportNote).max(200_000),
  streams: z.array(ExportStream).max(200_000).default([]),
  authorGroups: z.array(z.unknown()).default([]),
  progress: z.array(z.unknown()).default([]),
});
export type ExportFile = z.infer<typeof ExportFile>;

export const EXPORT_NOTICE = '本文件含笔记的分享参数，等同于分享链接；只发给信任的人。用 XHS Player 播放器左栏的「导入」打开。';

/** NoteRow → 导出用 NoteRef（去掉库内派生字段）。 */
function toRef(r: NoteRow): NoteRef {
  const ref: Partial<NoteRow> = { ...r };
  delete ref.key; delete ref.authorId; delete ref.updatedAt;
  return ref as NoteRef;
}

export async function exportPlaylists(lib: Library, pids: string[], now = Date.now()): Promise<ExportFile> {
  const db = lib.db;
  const ps = (await db.playlists.bulkGet(pids)).filter((p): p is PlaylistRow => !!p);
  const playlists: ExportFile['playlists'] = [];
  const keys = new Set<NoteKey>();
  for (const p of ps) {
    const items = await lib.playlists.keys(p.id);
    items.forEach((k) => keys.add(k));
    playlists.push({ name: p.name, items });
  }
  const ks = [...keys];
  const notes = (await db.notes.bulkGet(ks)).filter((x): x is NoteRow => !!x);
  const streams = (await db.streams.bulkGet(ks)).filter((x): x is StreamRow => !!x && x.expiresAt > now);
  return {
    format: EXPORT_FORMAT, schema: EXPORT_SCHEMA, exportedAt: now, notice: EXPORT_NOTICE,
    playlists, noteRefs: notes.map(toRef), streams: streams.map((s) => ({ noteKey: s.noteKey, set: s.set })),
    authorGroups: [], progress: [],
  };
}

export type ImportResult = {
  /** 新建的列表（id、最终名称、曲目数）。 */
  created: { id: string; name: string; count: number }[];
  /** 同名且内容相同、因此跳过的列表名。 */
  skipped: string[];
  notesAdded: number;
  streamsAdded: number;
  /** 被丢弃的条目数（笔记缺失或字段不合法）。 */
  dropped: number;
};

/** 解析文件文本；格式不对抛出可读的错误。 */
export function parseExport(text: string): ExportFile {
  if (text.length > MAX_IMPORT_BYTES) throw new Error('文件太大，不像是 XHS Player 的导出文件');
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error('不是有效的 JSON 文件'); }
  const fmt = (raw as { format?: unknown; schema?: unknown } | null);
  if (!fmt || fmt.format !== EXPORT_FORMAT) throw new Error('不是 XHS Player 的导出文件');
  if (fmt.schema !== EXPORT_SCHEMA) throw new Error(`文件版本 ${String(fmt.schema)} 不受支持，请先更新插件`);
  const r = ExportFile.safeParse(raw);
  if (!r.success) throw new Error('文件内容不完整或已损坏');
  return r.data;
}

export async function importLibrary(
  lib: Library,
  file: ExportFile,
  opts: { acceptUrl: (u: string) => boolean; now?: number },
): Promise<ImportResult> {
  const now = opts.now ?? Date.now();
  const db = lib.db;
  const ok = opts.acceptUrl;
  const res: ImportResult = { created: [], skipped: [], notesAdded: 0, streamsAdded: 0, dropped: 0 };

  // 1) 清洗：笔记（封面地址不合格就去掉）、播放地址（任何一条不合格整组丢弃；已过期丢弃）
  const notes = new Map<NoteKey, NoteRef>();
  for (const n of file.noteRefs) {
    const ref: NoteRef = { ...n };
    if (ref.cover && !ok(ref.cover)) delete ref.cover;
    notes.set(noteKey(ref.platform, ref.noteId), ref);
  }
  const streams = new Map<NoteKey, StreamSet>();
  for (const s of file.streams) {
    const k = s.noteKey as NoteKey;
    if (!notes.has(k) || s.set.expiresAt <= now) continue;
    if (!s.set.streams.every((x) => ok(x.url) && x.fallbackUrls.every(ok))) continue;
    streams.set(k, s.set);
  }

  await db.transaction('rw', [db.notes, db.playlists, db.items, db.streams], async () => {
    // 2) 笔记：新的直接入库；已有的只补空字段（不覆盖本机标题 / 令牌）
    for (const [key, ref] of notes) {
      const old = await db.notes.get(key);
      if (!old) {
        await db.notes.put({ ...ref, key, authorId: ref.author.id, updatedAt: now });
        res.notesAdded++;
        continue;
      }
      const patch: Partial<NoteRow> = {};
      if (!old.ctxToken && ref.ctxToken) { patch.ctxToken = ref.ctxToken; if (ref.ctxSource) patch.ctxSource = ref.ctxSource; }
      if (!old.cover && ref.cover) patch.cover = ref.cover;
      if (!old.durationMs && ref.durationMs) patch.durationMs = ref.durationMs;
      if (Object.keys(patch).length) await db.notes.update(key, patch);
    }
    // 3) 播放地址：取更晚过期的
    for (const [key, set] of streams) {
      const old = await db.streams.get(key);
      if (old && old.expiresAt >= set.expiresAt) continue;
      await db.streams.put({ noteKey: key, set, expiresAt: set.expiresAt });
      res.streamsAdded++;
    }
    // 4) 列表：总是新建；同名且内容相同 → 跳过；同名不同内容 → 加后缀
    const existing = await db.playlists.toArray();
    const names = new Set(existing.map((p) => p.name));
    for (const pl of file.playlists) {
      const seen = new Set<NoteKey>();
      const keys: NoteKey[] = [];
      for (const raw of pl.items) {
        const k = raw as NoteKey;
        if (seen.has(k)) continue;
        if (!notes.has(k) && !(await db.notes.get(k))) { res.dropped++; continue; }
        seen.add(k);
        keys.push(k);
      }
      let same = false;
      for (const p of existing) {
        if (p.name !== pl.name) continue;
        const cur = await lib.playlists.keys(p.id);
        if (cur.length === keys.length && cur.every((k, i) => k === keys[i])) { same = true; break; }
      }
      if (same) { res.skipped.push(pl.name); continue; }
      let name = pl.name;
      for (let i = 1; names.has(name); i++) name = `${pl.name}（导入${i > 1 ? ' ' + i : ''}）`;
      names.add(name);
      const id = crypto.randomUUID();
      await db.playlists.add({ id, name, kind: 'manual', createdAt: now, updatedAt: now });
      let rank: string | null = null;
      await db.items.bulkAdd(keys.map((k) => { rank = rankAfter(rank); return { id: crypto.randomUUID(), playlistId: id, rank, noteKey: k, addedAt: now }; }));
      res.created.push({ id, name, count: keys.length });
    }
  });
  return res;
}
