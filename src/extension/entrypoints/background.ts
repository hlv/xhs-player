/*
 * background.ts — SW：C-X2b 协调（B1 最小版）。
 *  - 内容脚本（平台页源，无权访问扩展 IDB）经 TypedBus 把笔记写入库、读列表、加入列表；
 *  - 页面落到验证页 → 熔断（N-58）；
 *  - 工具栏按钮 → 打开（或聚焦）播放器页。
 * 无内存状态（U-X2b）：库在 IDB，熔断在 storage。不写日志：载荷含 ctxToken。
 */
import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { dispatch, type Handlers } from '../../shared/bus';
import { XpDb } from '../core/db';
import { Library } from '../core/library';
import { storageStore, tripBreaker, webLock, type X4Deps } from '../net/x4';

export default defineBackground(() => {
  const lib = new Library(new XpDb());
  const x4: X4Deps = { store: storageStore(browser.storage.local), lock: webLock };
  const PLAYER = browser.runtime.getURL('/player.html');

  const notifyChanged = (noteKey?: string) => {
    browser.runtime.sendMessage({ type: 'library.changed', payload: noteKey ? { noteKey } : {} }).catch(() => {});
  };

  const handlers: Handlers = {
    'note.ingest': async ({ ref, streams }) => {
      const noteKey = await lib.ingest(ref, streams);
      notifyChanged(noteKey);
      return { noteKey };
    },
    'playlists.list': async () => ({ playlists: await lib.playlists.list() }),
    'playlist.create': async ({ name }) => {
      const id = await lib.playlists.create(name);
      notifyChanged();
      return { id };
    },
    'playlist.addNote': async ({ playlistId, noteKey }) => {
      const k = noteKey as `xhs:${string}`;
      if (!(await lib.notes.get(k))) throw new Error('笔记未入库');
      const r = await lib.playlists.addNote(playlistId, k);
      notifyChanged(noteKey);
      return { added: r.added };
    },
    'capture.anomaly': async ({ reason }) => ({ breaker: await tripBreaker(x4, reason) }),
    'breaker.get': async () => ({ breaker: (await x4.store.get()).breaker }),
  };

  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id) return;
    const p = dispatch(handlers, msg);
    p.then((r) => { if (r !== undefined) sendResponse(r); });
    // 只有本总线且有处理器的消息才保持通道
    const t = (msg as { type?: unknown } | null)?.type;
    return typeof t === 'string' && t in handlers ? true : undefined;
  });

  browser.action.onClicked.addListener(async () => {
    const tabs = await browser.tabs.query({ url: PLAYER });
    const t = tabs[0];
    if (t?.id !== undefined) {
      await browser.tabs.update(t.id, { active: true });
      if (t.windowId !== undefined) await browser.windows.update(t.windowId, { focused: true });
    } else {
      await browser.tabs.create({ url: PLAYER });
    }
  });
});
