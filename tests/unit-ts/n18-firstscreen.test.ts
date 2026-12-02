/*
 * WP-2 DoD：N-18 项基准 ≤ N-02。库 50 000 NoteRef（N-18），单列表 5 000 项（N-12），
 * 首屏 = 读 200 项（列表按 rank 前 200 + 取对应笔记；库视图按 capturedAt 倒序 200），≤ 1.0 s（N-02）。
 * 环境：Node + fake-indexeddb（L4 证据；Chrome 真 IDB 的 L2 实测见 tests/integration）。
 */
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { XpDb } from '../../src/extension/core/db';
import { Library } from '../../src/extension/core/library';
import { rankAfter } from '../../src/extension/core/rank';
import type { ItemRow, NoteRow } from '../../src/extension/core/db';

const N18 = 50_000; // N-18
const N12 = 5_000; // N-12
const N02_MS = 1_000; // N-02

describe('N-18 首屏基准', () => {
  it(`库 ${N18} 项、列表 ${N12} 项：首屏 200 项 ≤ ${N02_MS} ms`, async () => {
    const db = new XpDb('bench', { indexedDB: new IDBFactory(), IDBKeyRange });
    const lib = new Library(db);
    const notes: NoteRow[] = [];
    for (let i = 0; i < N18; i++) {
      const id = 'n' + i.toString(36).padStart(6, '0');
      notes.push({ key: `xhs:${id}`, platform: 'xhs', noteId: id, kind: 'video', title: '标题'.repeat(8) + i, author: { id: 'a' + (i % 500), name: '作者' + (i % 500) },
        authorId: 'a' + (i % 500), capturedAt: 1e12 + i, updatedAt: 1e12 + i, sourceCtx: 'collect' });
    }
    await db.notes.bulkAdd(notes);
    const pid = await lib.playlists.create('bench');
    const items: ItemRow[] = [];
    let r: string | null = null;
    for (let i = 0; i < N12; i++) { r = rankAfter(r); items.push({ id: 'i' + i, playlistId: pid, rank: r, noteKey: notes[(i * 7) % N18]!.key, addedAt: i }); }
    await db.items.bulkAdd(items);

    const t0 = performance.now();
    const page = await lib.playlists.items(pid, 0, 200);
    const rows = await lib.notes.bulkGet(page.map((x) => x.noteKey));
    const t1 = performance.now();
    const recent = await lib.notes.recent(200);
    const t2 = performance.now();
    const lists = await lib.playlists.list();
    const t3 = performance.now();

    console.warn(`[N-18 bench] 列表首屏 ${(t1 - t0).toFixed(1)} ms；库视图首屏 ${(t2 - t1).toFixed(1)} ms；列表清单 ${(t3 - t2).toFixed(1)} ms（fake-indexeddb）`);
    expect(page).toHaveLength(200);
    expect(rows.every(Boolean)).toBe(true);
    expect(recent).toHaveLength(200);
    expect(lists[0]?.count).toBe(N12);
    expect(t1 - t0).toBeLessThanOrEqual(N02_MS);
    expect(t2 - t1).toBeLessThanOrEqual(N02_MS);
  }, 300_000);
});
