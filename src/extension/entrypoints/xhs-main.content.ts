/*
 * xhs-main.content.ts — MAIN world（C-I2a 的读数半边）。
 * 只在收到 isolated world 的私有事件时，读取当前页面已有的全局 state 中的这一篇笔记并回传。
 * 不包裹 fetch/XHR（采集在 B3），不发任何请求，不改页面。
 */
import { defineContentScript } from 'wxt/utils/define-content-script';
import { PAGE_EVT_REQ, PAGE_EVT_RES, pickNoteJsonFromWindow } from '../xhs/adapter';

export default defineContentScript({
  matches: ['https://www.xiaohongshu.com/*'],
  world: 'MAIN',
  runAt: 'document_idle',
  main() {
    document.addEventListener(PAGE_EVT_REQ, (ev) => {
      let id = '';
      let note: string | null = null;
      try {
        const d = JSON.parse(String((ev as CustomEvent).detail)) as { id?: unknown; noteId?: unknown };
        id = typeof d.id === 'string' ? d.id : '';
        if (typeof d.noteId === 'string') note = pickNoteJsonFromWindow(window, d.noteId);
      } catch { /* 绝不影响页面 */ }
      document.dispatchEvent(new CustomEvent(PAGE_EVT_RES, { detail: JSON.stringify({ id, note }) }));
    });
  },
});
