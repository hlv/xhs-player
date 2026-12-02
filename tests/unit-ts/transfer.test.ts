// C-E5a 导出 / 导入：往返一致、重复导入幂等、同名加后缀、不覆盖本机数据、不可信地址过滤、格式校验。
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { XpDb } from '../../src/extension/core/db';
import { Library } from '../../src/extension/core/library';
import { exportPlaylists, importLibrary, parseExport, type ExportFile } from '../../src/extension/core/transfer';
import type { NoteRef, StreamSet } from '../../src/shared/types';

const NOW = 1_800_000_000_000;
const ref = (id: string, extra: Partial<NoteRef> = {}): NoteRef => ({
  platform: 'xhs', noteId: id, kind: 'video', title: 'T' + id, author: { id: 'a' + id, name: 'A' + id }, capturedAt: 100, sourceCtx: 'manual',
  ctxToken: 'tok-' + id, ctxSource: 'pc_collect', cover: 'https://ok.example/c' + id, ...extra,
});
const set = (expiresAt: number, url = 'https://ok.example/v.mp4'): StreamSet => ({ streams: [{ url, fallbackUrls: [], codec: 'h264', media: 'video' }], resolvedAt: 0, expiresAt });
const acceptUrl = (u: string) => u.startsWith('https://ok.example/');
const mk = () => new Library(new XpDb('t' + Math.random(), { indexedDB: new IDBFactory(), IDBKeyRange }));
const roundTrip = (f: ExportFile) => parseExport(JSON.stringify(f));

let src: Library;
let runA: string;
let runB: string;
beforeEach(async () => {
  src = mk();
  await src.ingest(ref('n1'), set(NOW + 3600_000), NOW);
  await src.ingest(ref('n2'), set(NOW - 1), NOW); // 已过期：不导出
  await src.ingest(ref('n3'), null, NOW);
  runA = await src.playlists.create('晨跑', NOW);
  for (const k of ['xhs:n3', 'xhs:n1', 'xhs:n2'] as const) await src.playlists.addNote(runA, k, NOW);
  runB = await src.playlists.create('睡前', NOW);
  await src.playlists.addNote(runB, 'xhs:n3', NOW);
});

describe('导出', () => {
  it('多个列表 + 被引用笔记（含 ctxToken）+ 仅未过期的播放地址', async () => {
    const f = await exportPlaylists(src, [runA, runB], NOW);
    expect(f.format).toBe('xhsplayer-export');
    expect(f.playlists.map((p) => p.name).sort()).toEqual(['晨跑', '睡前']);
    expect(f.playlists.find((p) => p.name === '晨跑')?.items).toEqual(['xhs:n3', 'xhs:n1', 'xhs:n2']);
    expect(f.noteRefs.map((n) => n.noteId).sort()).toEqual(['n1', 'n2', 'n3']);
    expect(f.noteRefs.find((n) => n.noteId === 'n1')).toMatchObject({ ctxToken: 'tok-n1', ctxSource: 'pc_collect' });
    expect(f.noteRefs[0]).not.toHaveProperty('key');
    expect(f.streams.map((s) => s.noteKey)).toEqual(['xhs:n1']);
  });
  it('分享单个列表：只带该列表引用的笔记', async () => {
    const f = await exportPlaylists(src, [runB], NOW);
    expect(f.playlists).toEqual([{ name: '睡前', items: ['xhs:n3'] }]);
    expect(f.noteRefs.map((n) => n.noteId)).toEqual(['n3']);
  });
});

describe('导入', () => {
  it('往返一致：空库导入后列表、顺序、令牌、播放地址都在', async () => {
    const dst = mk();
    const r = await importLibrary(dst, roundTrip(await exportPlaylists(src, [runA, runB], NOW)), { acceptUrl, now: NOW });
    expect(r.created.map((c) => [c.name, c.count]).sort()).toEqual([['晨跑', 3], ['睡前', 1]]);
    expect(r).toMatchObject({ skipped: [], notesAdded: 3, streamsAdded: 1, dropped: 0 });
    const id = r.created.find((c) => c.name === '晨跑')!.id;
    expect(await dst.playlists.keys(id)).toEqual(['xhs:n3', 'xhs:n1', 'xhs:n2']);
    expect((await dst.notes.get('xhs:n1'))?.ctxToken).toBe('tok-n1');
    expect(await dst.streams.getFresh('xhs:n1', NOW)).not.toBeNull();
    // 导入后的列表可以继续正常追加（rank 合法）
    await dst.notes.upsert(ref('n9'), NOW);
    expect((await dst.playlists.addNote(id, 'xhs:n9', NOW)).added).toBe(true);
    expect((await dst.playlists.keys(id)).at(-1)).toBe('xhs:n9');
  });
  it('重复导入同一个文件：同名且内容相同 → 跳过，不产生重复列表', async () => {
    const f = roundTrip(await exportPlaylists(src, [runA, runB], NOW));
    const r = await importLibrary(src, f, { acceptUrl, now: NOW });
    expect(r.created).toEqual([]);
    expect(r.skipped.sort()).toEqual(['晨跑', '睡前']);
    expect((await src.playlists.list()).length).toBe(2);
  });
  it('同名不同内容 → 新建并加后缀', async () => {
    const f = roundTrip(await exportPlaylists(src, [runA], NOW));
    await src.playlists.removeItem((await src.playlists.items(runA))[0]!.id);
    const r1 = await importLibrary(src, f, { acceptUrl, now: NOW });
    expect(r1.created.map((c) => c.name)).toEqual(['晨跑（导入）']);
    const r2 = await importLibrary(src, { ...f, playlists: [{ name: '晨跑', items: ['xhs:n1'] }] }, { acceptUrl, now: NOW });
    expect(r2.created.map((c) => c.name)).toEqual(['晨跑（导入 2）']);
  });
  it('已有笔记不被覆盖，只补空字段；播放地址取更晚过期的', async () => {
    const dst = mk();
    await dst.ingest(ref('n1', { title: '我的标题', ctxToken: undefined, cover: undefined }), set(NOW + 10), NOW);
    await importLibrary(dst, roundTrip(await exportPlaylists(src, [runA, runB], NOW)), { acceptUrl, now: NOW });
    const n = await dst.notes.get('xhs:n1');
    expect(n).toMatchObject({ title: '我的标题', ctxToken: 'tok-n1', cover: 'https://ok.example/cn1' });
    expect((await dst.db.streams.get('xhs:n1'))?.expiresAt).toBe(NOW + 3600_000);
  });
  it('不可信地址：封面去掉、整组播放地址丢弃；未知条目忽略', async () => {
    const dst = mk();
    const f = roundTrip(await exportPlaylists(src, [runA], NOW));
    f.noteRefs[0]!.cover = 'javascript:alert(1)';
    f.streams = [{ noteKey: 'xhs:n1', set: set(NOW + 3600_000, 'https://evil.example/x.mp4') }];
    f.playlists[0]!.items.push('xhs:ghost');
    const r = await importLibrary(dst, f, { acceptUrl, now: NOW });
    expect(r.streamsAdded).toBe(0);
    expect(r.dropped).toBe(1);
    expect((await dst.notes.get(('xhs:' + f.noteRefs[0]!.noteId) as `xhs:${string}`))?.cover).toBeUndefined();
    expect(await dst.streams.getFresh('xhs:n1', NOW)).toBeNull();
  });
});

describe('parseExport', () => {
  it('非 JSON / 非本格式 / 版本不符 / 结构损坏 → 可读错误', () => {
    expect(() => parseExport('not json')).toThrow('不是有效的 JSON');
    expect(() => parseExport('{"a":1}')).toThrow('不是 XHS Player 的导出文件');
    expect(() => parseExport('{"format":"xhsplayer-export","schema":9}')).toThrow('不受支持');
    expect(() => parseExport('{"format":"xhsplayer-export","schema":1,"exportedAt":0,"playlists":[{"name":""}],"noteRefs":[]}')).toThrow('损坏');
  });
});
