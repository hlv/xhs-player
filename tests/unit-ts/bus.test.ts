// U-X2a TypedBus：判别联合 + zod 双向校验。
import { describe, expect, it } from 'vitest';
import { createSender, dispatch, type Handlers } from '../../src/shared/bus';
import { noteKey, parseNoteKey, NoteRef } from '../../src/shared/types';

const ref: NoteRef = { platform: 'xhs', noteId: 'n1', kind: 'video', title: 't', author: { id: 'a', name: 'A' }, capturedAt: 1, sourceCtx: 'manual' };

function wire(h: Handlers) {
  return createSender((env) => dispatch(h, structuredClone(env)));
}

describe('TypedBus', () => {
  it('请求经校验分派，响应经校验返回', async () => {
    const call = wire({ 'playlist.create': ({ name }) => ({ id: 'p:' + name }) });
    await expect(call('playlist.create', { name: 'x' })).resolves.toEqual({ id: 'p:x' });
  });
  it('发送端拒绝非法载荷（不发出）', async () => {
    let sent = 0;
    const call = createSender(async () => { sent++; return undefined; });
    await expect(call('playlist.create', { name: '' })).rejects.toThrow('schema:req');
    expect(sent).toBe(0);
  });
  it('接收端拒绝非法载荷', async () => {
    const r = await dispatch({ 'playlist.create': () => ({ id: 'x' }) }, { type: 'playlist.create', payload: { name: 3 } });
    expect(r).toEqual({ ok: false, error: 'schema:req:playlist.create' });
  });
  it('处理器返回非法响应 → schema:res', async () => {
    const call = wire({ 'playlist.create': () => ({ id: 7 } as never) });
    await expect(call('playlist.create', { name: 'x' })).rejects.toThrow('schema:res');
  });
  it('处理器异常 → 错误回复，不抛到对端进程', async () => {
    const r = await dispatch({ 'breaker.get': () => { throw new Error('boom'); } }, { type: 'breaker.get', payload: {} });
    expect(r).toEqual({ ok: false, error: 'boom' });
  });
  it('非总线消息 / 无处理器 → undefined（留给其他监听者）', async () => {
    expect(await dispatch({}, { type: 'capture.raw' })).toBeUndefined();
    expect(await dispatch({}, { type: 'breaker.get', payload: {} })).toBeUndefined();
  });
  it('note.ingest 携带 NoteRef 与空流', async () => {
    const call = wire({ 'note.ingest': ({ ref: r }) => ({ noteKey: noteKey(r.platform, r.noteId) }) });
    await expect(call('note.ingest', { ref, streams: null })).resolves.toEqual({ noteKey: 'xhs:n1' });
  });
});

describe('NoteKey（U-K1c）', () => {
  it('往返', () => {
    expect(parseNoteKey(noteKey('xhs', 'abc'))).toEqual({ platform: 'xhs', noteId: 'abc' });
    expect(parseNoteKey('bad')).toBeNull();
    expect(parseNoteKey('yt:abc')).toBeNull();
  });
});
