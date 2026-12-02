/*
 * core/db.ts — C-R1b IndexedDB（U-R1b：Dexie 封装，schema 逐级迁移）。schema v1。
 * 扩展页与 SW 同源，共用同一个库；内容脚本（平台页源）不直接访问，经 TypedBus 交给 SW。
 */
import Dexie, { type DexieOptions, type Table } from 'dexie';
import type { NoteKey, NoteRef, StreamSet } from '../../shared/types';

export const DB_NAME = 'xhsplayer';

export type NoteRow = NoteRef & { key: NoteKey; authorId: string; updatedAt: number };
export type PlaylistRow = { id: string; name: string; kind: 'manual' | 'source'; sourceId?: string; createdAt: number; updatedAt: number };
export type ItemRow = { id: string; playlistId: string; rank: string; noteKey: NoteKey; addedAt: number };
/** 流缓存（B0 §④：缓存 84 h，留 10 min 余量；expiresAt 已扣余量）。 */
export type StreamRow = { noteKey: NoteKey; set: StreamSet; expiresAt: number };

export class XpDb extends Dexie {
  notes!: Table<NoteRow, NoteKey>;
  playlists!: Table<PlaylistRow, string>;
  items!: Table<ItemRow, string>;
  streams!: Table<StreamRow, NoteKey>;

  constructor(name = DB_NAME, opts?: DexieOptions) {
    super(name, opts);
    // v1。后续版本在此追加 this.version(2).stores(...).upgrade(...)，不改 v1 行。
    this.version(1).stores({
      notes: '&key, authorId, capturedAt, kind',
      playlists: '&id, updatedAt',
      items: '&id, [playlistId+rank], &[playlistId+noteKey], noteKey',
      streams: '&noteKey, expiresAt',
    });
  }
}
