/*
 * core/library.ts — K1 库：C-K1a NoteRefRepo、C-K1b PlaylistRepo、C-K1c Dedup，以及流缓存。
 * 口径（B1）：
 *  - 主键用去重键字符串 key = platform:noteId（U-K1c），platform/noteId 仍作字段保存。
 *  - 删除为硬删除：墓碑只为多设备同步服务，AD-07 已否决同步（CH-8）。
 *  - 同一列表内 noteKey 唯一（唯一复合索引兜底）；跨列表允许重复。
 */
import Dexie from 'dexie';
import { noteKey as mkKey, type NoteKey, type NoteRef, type StreamSet } from '../../shared/types';
import type { ItemRow, NoteRow, PlaylistRow, XpDb } from './db';
import { rankAfter, rankBetween } from './rank';

const uid = () => crypto.randomUUID();

export class NoteRepo {
  constructor(private db: XpDb) {}

  /** 新增或合并：capturedAt 保留首次；ctxToken 有新值就更新（RU-2）；其余字段取新值。 */
  async upsert(ref: NoteRef, now = Date.now()): Promise<NoteKey> {
    const key = mkKey(ref.platform, ref.noteId);
    await this.db.transaction('rw', this.db.notes, async () => {
      const old = await this.db.notes.get(key);
      const row: NoteRow = { ...old, ...ref, key, authorId: ref.author.id, updatedAt: now, capturedAt: old?.capturedAt ?? ref.capturedAt };
      if (!ref.ctxToken && old?.ctxToken) row.ctxToken = old.ctxToken;
      if (!ref.ctxSource && old?.ctxSource) row.ctxSource = old.ctxSource;
      await this.db.notes.put(row);
    });
    return key;
  }
  get(key: NoteKey) { return this.db.notes.get(key); }
  async bulkGet(keys: NoteKey[]): Promise<(NoteRow | undefined)[]> { return this.db.notes.bulkGet(keys); }
  count() { return this.db.notes.count(); }
  /** 库视图首屏：按采集时间倒序。 */
  recent(limit: number, offset = 0) { return this.db.notes.orderBy('capturedAt').reverse().offset(offset).limit(limit).toArray(); }
}

export type PlaylistSummary = { id: string; name: string; count: number };

export class PlaylistRepo {
  constructor(private db: XpDb) {}

  private range(pid: string) {
    return this.db.items.where('[playlistId+rank]').between([pid, Dexie.minKey], [pid, Dexie.maxKey]);
  }

  async create(name: string, now = Date.now()): Promise<string> {
    const n = name.trim();
    if (!n) throw new Error('列表名不能为空');
    const id = uid();
    await this.db.playlists.add({ id, name: n, kind: 'manual', createdAt: now, updatedAt: now });
    return id;
  }

  async rename(id: string, name: string, now = Date.now()): Promise<void> {
    const n = name.trim();
    if (!n) throw new Error('列表名不能为空');
    const c = await this.db.playlists.update(id, { name: n, updatedAt: now });
    if (!c) throw new Error('列表不存在');
  }

  async remove(id: string): Promise<void> {
    await this.db.transaction('rw', this.db.playlists, this.db.items, async () => {
      await this.range(id).delete();
      await this.db.playlists.delete(id);
    });
  }

  get(id: string) { return this.db.playlists.get(id); }

  async list(): Promise<PlaylistSummary[]> {
    const ps = await this.db.playlists.orderBy('updatedAt').reverse().toArray();
    return Promise.all(ps.map(async (p: PlaylistRow) => ({ id: p.id, name: p.name, count: await this.range(p.id).count() })));
  }

  /** 追加到末尾；已在本列表 → added=false（C-K1c）。 */
  async addNote(pid: string, key: NoteKey, now = Date.now()): Promise<{ added: boolean; itemId: string }> {
    return this.db.transaction('rw', this.db.playlists, this.db.items, async () => {
      if (!(await this.db.playlists.get(pid))) throw new Error('列表不存在');
      const dup = await this.db.items.where('[playlistId+noteKey]').equals([pid, key]).first();
      if (dup) return { added: false, itemId: dup.id };
      const last = await this.range(pid).last();
      const id = uid();
      await this.db.items.add({ id, playlistId: pid, rank: rankAfter(last?.rank), noteKey: key, addedAt: now });
      await this.db.playlists.update(pid, { updatedAt: now });
      return { added: true, itemId: id };
    });
  }

  async removeItem(itemId: string): Promise<void> { await this.db.items.delete(itemId); }

  /** 移到第 toIndex 位（0 起，按移除自身后的序号）；只改被移动项的 rank。 */
  async move(itemId: string, toIndex: number): Promise<void> {
    await this.db.transaction('rw', this.db.items, async () => {
      const it = await this.db.items.get(itemId);
      if (!it) throw new Error('条目不存在');
      const others = (await this.range(it.playlistId).toArray()).filter((x) => x.id !== itemId);
      const i = Math.max(0, Math.min(toIndex, others.length));
      const before = others[i - 1]?.rank ?? '';
      const after = others[i]?.rank ?? null;
      await this.db.items.update(itemId, { rank: after === null ? rankAfter(before || null) : rankBetween(before, after) });
    });
  }

  /** 按顺序读一页（首屏 200 项，N-02）。 */
  items(pid: string, offset = 0, limit = 200): Promise<ItemRow[]> { return this.range(pid).offset(offset).limit(limit).toArray(); }
  count(pid: string) { return this.range(pid).count(); }
  async keys(pid: string): Promise<NoteKey[]> { return (await this.range(pid).toArray()).map((x) => x.noteKey); }
}

export class StreamCache {
  constructor(private db: XpDb) {}
  async put(key: NoteKey, set: StreamSet): Promise<void> { await this.db.streams.put({ noteKey: key, set, expiresAt: set.expiresAt }); }
  /** 未过期才返回（expiresAt 已含 N-08 的 10 min 余量）。 */
  async getFresh(key: NoteKey, now = Date.now()): Promise<StreamSet | null> {
    const r = await this.db.streams.get(key);
    return r && now < r.expiresAt ? r.set : null;
  }
  async invalidate(key: NoteKey): Promise<void> { await this.db.streams.delete(key); }
}

export class Library {
  readonly notes: NoteRepo;
  readonly playlists: PlaylistRepo;
  readonly streams: StreamCache;
  constructor(readonly db: XpDb) {
    this.notes = new NoteRepo(db);
    this.playlists = new PlaylistRepo(db);
    this.streams = new StreamCache(db);
  }
  /** 笔记与流一起入库。 */
  async ingest(ref: NoteRef, streams: StreamSet | null, now = Date.now()): Promise<NoteKey> {
    const key = await this.notes.upsert(ref, now);
    if (streams) await this.streams.put(key, streams);
    return key;
  }
}
