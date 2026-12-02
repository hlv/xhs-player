/*
 * xhs.content.ts — isolated world：C-I2a「加入」按钮 + 验证页检测。
 *  - 笔记详情页（含 SPA 弹层改写的 URL）右下角显示浮动按钮；点击时向 MAIN world 要当前页面已有的笔记数据，
 *    在本地解析成 NoteRef + StreamSet，经 TypedBus 交 SW 入库，再选择要加入的列表。不发任何平台请求。
 *  - 当前页面落到验证页 → capture.anomaly → SW 熔断（N-58）。
 * 浮动按钮不依赖页面选择器（注入点变化风险，§1.1），UI 放在 Shadow DOM 里，不影响页面样式。
 */
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { createSender } from '../../shared/bus';
import { noteIdFromPath, PAGE_EVT_REQ, PAGE_EVT_RES, toNoteRef, toStreamSet } from '../xhs/adapter';
import { isVerifyPath, stripQuery } from '../xhs/classify';

const call = createSender((env) => browser.runtime.sendMessage(env));

const CSS = `
:host { all: initial; }
.fab { position: fixed; right: 24px; bottom: 96px; z-index: 2147483646; font: 14px/1.4 system-ui, sans-serif; }
button { font: inherit; cursor: pointer; border-radius: 8px; border: 1px solid #c9c2b8; background: #f6f1ea; color: #3b3530; padding: 6px 12px; }
button:hover { background: #ece4d9; }
.main { background: #5b6b5d; color: #fff; border-color: #4a584c; box-shadow: 0 2px 8px rgba(0,0,0,.2); }
.main:hover { background: #4a584c; }
.panel { position: absolute; right: 0; bottom: 44px; width: 260px; max-height: 360px; overflow: auto; background: #fffdf9; color: #3b3530;
  border: 1px solid #d9d1c5; border-radius: 10px; padding: 10px; box-shadow: 0 4px 16px rgba(0,0,0,.18); }
.panel[hidden] { display: none; }
.row { display: flex; gap: 6px; margin-top: 6px; }
.row input { flex: 1; min-width: 0; font: inherit; padding: 5px 8px; border: 1px solid #c9c2b8; border-radius: 6px; }
.list button { display: block; width: 100%; text-align: left; margin-top: 4px; }
.msg { margin: 0 0 6px; color: #5d5650; word-break: break-all; }
.err { color: #9c3b33; }
`;

type Ingested = { noteKey: string; title: string };

function requestNoteJson(noteId: string, timeoutMs = 1500): Promise<string | null> {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const onRes = (ev: Event) => {
      try {
        const d = JSON.parse(String((ev as CustomEvent).detail)) as { id?: string; note?: string | null };
        if (d.id !== id) return;
        document.removeEventListener(PAGE_EVT_RES, onRes);
        clearTimeout(t);
        resolve(typeof d.note === 'string' ? d.note : null);
      } catch { /* 忽略他人事件 */ }
    };
    const t = setTimeout(() => { document.removeEventListener(PAGE_EVT_RES, onRes); resolve(null); }, timeoutMs);
    document.addEventListener(PAGE_EVT_RES, onRes);
    document.dispatchEvent(new CustomEvent(PAGE_EVT_REQ, { detail: JSON.stringify({ id, noteId }) }));
  });
}

export default defineContentScript({
  matches: ['https://www.xiaohongshu.com/*'],
  runAt: 'document_idle',
  main(ctx) {
    const host = document.createElement('div');
    host.setAttribute('data-xhsplayer', '');
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>${CSS}</style>
      <div class="fab" hidden>
        <div class="panel" hidden>
          <p class="msg"></p>
          <div class="list"></div>
          <div class="row"><input placeholder="新建列表名" maxlength="200"><button class="new">新建并加入</button></div>
        </div>
        <button class="main" title="把当前笔记加入播放列表（只读当前页面数据，不发请求）">＋ 加入播放列表</button>
      </div>`;
    const $ = <T extends Element>(s: string) => root.querySelector(s) as T;
    const fab = $<HTMLDivElement>('.fab');
    const panel = $<HTMLDivElement>('.panel');
    const msg = $<HTMLParagraphElement>('.msg');
    const list = $<HTMLDivElement>('.list');
    const input = $<HTMLInputElement>('input');
    let current: Ingested | null = null;

    const say = (t: string, err = false) => { msg.textContent = t; msg.classList.toggle('err', err); };

    async function ingestCurrent(): Promise<Ingested | null> {
      const noteId = noteIdFromPath(location.pathname);
      if (!noteId) { say('当前不是笔记详情页。', true); return null; }
      const json = await requestNoteJson(noteId);
      if (!json) { say('页面数据里没有这篇笔记。请刷新本页（F5）后再点「加入」。', true); return null; }
      let note: Record<string, unknown>;
      try { note = JSON.parse(json) as Record<string, unknown>; } catch { say('笔记数据无法解析。', true); return null; }
      const now = Date.now();
      const q = new URLSearchParams(location.search);
      const c: Parameters<typeof toNoteRef>[2] = { sourceCtx: 'manual', now };
      const tok = q.get('xsec_token');
      const src = q.get('xsec_source');
      if (tok) c.xsecToken = tok;
      if (src) c.xsecSource = src;
      const ref = toNoteRef(note, noteId, c);
      const streams = toStreamSet(note, now);
      if (!streams) { say(ref.kind === 'image' ? '图文笔记没有可播放的音视频，未加入。' : '没有找到可播放的流（可能只有 HEVC），未加入。', true); return null; }
      const r = await call('note.ingest', { ref, streams });
      return { noteKey: r.noteKey, title: ref.title };
    }

    async function renderLists() {
      const { playlists } = await call('playlists.list', {});
      list.textContent = '';
      if (!playlists.length) { const p = document.createElement('p'); p.className = 'msg'; p.textContent = '还没有列表，先新建一个。'; list.append(p); }
      for (const pl of playlists) {
        const b = document.createElement('button');
        b.textContent = `${pl.name}（${pl.count}）`;
        b.onclick = () => addTo(pl.id, pl.name);
        list.append(b);
      }
    }

    async function addTo(playlistId: string, name: string) {
      if (!current) return;
      try {
        const r = await call('playlist.addNote', { playlistId, noteKey: current.noteKey });
        say(r.added ? `已加入「${name}」：${current.title}` : `「${name}」里已有这篇。`);
        await renderLists();
      } catch (e) { say('加入失败：' + (e instanceof Error ? e.message : String(e)), true); }
    }

    $<HTMLButtonElement>('.main').onclick = async () => {
      if (!panel.hidden) { panel.hidden = true; return; }
      panel.hidden = false;
      list.textContent = '';
      say('读取当前笔记…');
      try {
        current = await ingestCurrent();
        if (!current) return;
        say(`已入库：${current.title}。选择要加入的列表：`);
        await renderLists();
      } catch (e) {
        say('出错：' + (e instanceof Error ? e.message : String(e)) + '（扩展刚重载？请刷新本页）', true);
      }
    };
    $<HTMLButtonElement>('.new').onclick = async () => {
      const name = input.value.trim();
      if (!name || !current) return;
      try {
        const { id } = await call('playlist.create', { name });
        input.value = '';
        await addTo(id, name);
      } catch (e) { say('新建失败：' + (e instanceof Error ? e.message : String(e)), true); }
    };

    document.documentElement.append(host);

    let lastHref = '';
    let reported = '';
    const tick = () => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      const onNote = noteIdFromPath(location.pathname) !== null;
      fab.hidden = !onNote;
      if (!onNote) panel.hidden = true;
      if (isVerifyPath(location.pathname) && reported !== location.pathname) {
        reported = location.pathname;
        call('capture.anomaly', { reason: 'verify-page', url: stripQuery(location.href) }).catch(() => {});
      }
    };
    tick();
    ctx.setInterval(tick, 700); // SPA 改写 URL 不触发事件；轮询 location 本身不发请求
  },
});
