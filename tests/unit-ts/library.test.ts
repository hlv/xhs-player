// U-K1a/b/c + C-R1b：Dexie schema v1（fake-indexeddb）。
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { XpDb } from '../../src/extension/core/db';
import { Library } from '../../src/extension/core/library';
import type { NoteRef, StreamSet } from '../../src/shared/types';

const ref = (id: string, extra: Partial<NoteRef> = {}): NoteRef => ({
  platform: 'xhs', noteId: id, kind: 'video', title: 'T' + id, author: { id: 'a' + id, name: 'A' }, capturedAt: 100, sourceCtx: 'manual', ...extra,
});
const set = (expiresAt: number): StreamSet => ({ streams: [{ url: 'https://cdn.example/v.mp4', fallbackUrls: [], codec: 'h264', media: 'video' }], resolvedAt: 0, expiresAt });

let lib: Library;
beforeEach(() => {
  lib = new Library(new XpDb('t' + Math.random(), { indexedDB: new IDBFactory(), IDBKeyRange }));
});

describe('NoteRepo（U-K1a）', () => {
  it('往返序列化', async () => {
    const k = await lib.notes.upsert(ref('n1', { ctxToken: 'tok', cover: 'https://c/x.jpg', durationMs: 5 }));
    expect(k).toBe('xhs:n1');
    const r = await lib.notes.get(k);
    expect(r).toMatchObject(ref('n1', { ctxToken: 'tok', cover: 'https://c/x.jpg', durationMs: 5 }));
  });
  it('合并：capturedAt 保留首次；ctxToken 有新值才更新', async () => {
    await lib.notes.upsert(ref('n1', { ctxToken: 'old', capturedAt: 1 }));
    await lib.notes.upsert(ref('n1', { title: 'new', capturedAt: 9 }));
    let r = await lib.notes.get('xhs:n1');
    expect(r?.ctxToken).toBe('old');
    expect(r?.capturedAt).toBe(1);
    expect(r?.title).toBe('new');
    await lib.notes.upsert(ref('n1', { ctxToken: 'fresh' }));
    r = await lib.notes.get('xhs:n1');
    expect(r?.ctxToken).toBe('fresh');
  });
});

describe('PlaylistRepo（U-K1b）+ Dedup（U-K1c）', () => {
  it('建、重命名、列出计数、删（级联条目）', async () => {
    const p = await lib.playlists.create(' 晨跑 ');
    await expect(lib.playlists.create('  ')).rejects.toThrow();
    await lib.playlists.rename(p, '夜跑');
    for (const id of ['a', 'b']) { await lib.notes.upsert(ref(id)); await lib.playlists.addNote(p, `xhs:${id}`); }
    expect(await lib.playlists.list()).toEqual([{ id: p, name: '夜跑', count: 2 }]);
    await lib.playlists.remove(p);
    expect(await lib.playlists.list()).toEqual([]);
    expect(await lib.db.items.count()).toBe(0);
    expect(await lib.notes.count()).toBe(2); // 笔记仍在库中
  });
  it('同一列表内去重；跨列表允许重复', async () => {
    const p = await lib.playlists.create('p');
    const q = await lib.playlists.create('q');
    expect((await lib.playlists.addNote(p, 'xhs:a')).added).toBe(true);
    expect((await lib.playlists.addNote(p, 'xhs:a')).added).toBe(false);
    expect((await lib.playlists.addNote(q, 'xhs:a')).added).toBe(true);
    expect(await lib.playlists.count(p)).toBe(1);
  });
  it('移动只改被移动项的 rank；顺序正确', async () => {
    const p = await lib.playlists.create('p');
    const ids: string[] = [];
    for (const k of ['a', 'b', 'c', 'd']) ids.push((await lib.playlists.addNote(p, `xhs:${k}`)).itemId);
    const before = await lib.playlists.items(p);
    await lib.playlists.move(ids[3] as string, 0); // d 到最前
    await lib.playlists.move(ids[0] as string, 3); // a 到最后
    await lib.playlists.move(ids[1] as string, 1); // b 原地（移除自身后的第 1 位）
    expect(await lib.playlists.keys(p)).toEqual(['xhs:d', 'xhs:b', 'xhs:c', 'xhs:a']);
    const after = await lib.playlists.items(p);
    const changed = after.filter((x) => before.find((y) => y.id === x.id)?.rank !== x.rank).map((x) => x.noteKey).sort();
    expect(changed).toEqual(['xhs:a', 'xhs:b', 'xhs:d']);
  });
  it('删除条目；不存在的列表拒绝加入', async () => {
    const p = await lib.playlists.create('p');
    const { itemId } = await lib.playlists.addNote(p, 'xhs:a');
    await lib.playlists.removeItem(itemId);
    expect(await lib.playlists.count(p)).toBe(0);
    await expect(lib.playlists.addNote('nope', 'xhs:a')).rejects.toThrow('列表不存在');
  });
});

describe('StreamCache（N-08）', () => {
  it('未过期返回；到 expiresAt 即视为过期；invalidate 清除', async () => {
    await lib.ingest(ref('a'), set(1000));
    expect(await lib.streams.getFresh('xhs:a', 999)).not.toBeNull();
    expect(await lib.streams.getFresh('xhs:a', 1000)).toBeNull();
    await lib.streams.invalidate('xhs:a');
    expect(await lib.db.streams.count()).toBe(0);
  });
});
