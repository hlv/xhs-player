/*
 * L3 集成（Playwright + 解包扩展）。安全：
 *  1) --host-resolver-rules 把 *.xiaohongshu.com / *.xhscdn.com / xhslink.com 解析为 NOTFOUND——即使 route 漏网也连不出去；
 *  2) context.route 在请求阶段本地应答（笔记页 HTML 用真实样本 state 包裹；媒体用本地生成的 WAV）。
 * 覆盖：DNR 写请求阻断（testMatchOutcome，不发请求）；20 首手工列表循环（真实 IDB + 真实 <video>）；
 * 粘贴链接 → X4 → 入库；N-05 间隔；验证页熔断后不再发请求；N-18 首屏（真实 IndexedDB）。
 */
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 页面上下文里的扩展 API（只在 page.evaluate 内使用）
declare const chrome: any;

const ROOT = join(__dirname, '..', '..');
const EXT = join(ROOT, '.output', 'chrome-mv3');
const BLOCK_DNS = 'MAP *.xiaohongshu.com ~NOTFOUND, MAP xiaohongshu.com ~NOTFOUND, MAP *.xhscdn.com ~NOTFOUND, MAP xhscdn.com ~NOTFOUND, MAP xhslink.com ~NOTFOUND, MAP *.xhslink.com ~NOTFOUND';

function wav(seconds: number, rate = 8000): Buffer {
  const n = Math.floor(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  return b;
}
const WAV = wav(0.4);

type Hit = { url: string; method: string };
let ctx: BrowserContext;
let extId = '';
let dir = '';
const hits: Hit[] = [];
let notePage: (url: string) => { status: number; headers?: Record<string, string>; body: string } = () => ({ status: 404, body: '' });

test.beforeAll(async () => {
  expect(existsSync(join(EXT, 'manifest.json')), '先 npm run build').toBe(true);
  dir = mkdtempSync(join(tmpdir(), 'xhsplayer-pw-'));
  ctx = await chromium.launchPersistentContext(dir, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--host-resolver-rules=${BLOCK_DNS}`, '--autoplay-policy=no-user-gesture-required'],
  });
  await ctx.route(/^https?:\/\/([^/]*\.)?(xiaohongshu\.com|xhscdn\.com|xhslink\.com)\//, async (route) => {
    const req = route.request();
    hits.push({ url: req.url(), method: req.method() });
    if (/xhscdn\.com/.test(req.url())) return route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV });
    const r = notePage(req.url());
    return route.fulfill({ status: r.status, headers: { 'content-type': 'text/html; charset=utf-8', ...(r.headers ?? {}) }, body: r.body });
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  extId = new URL(sw.url()).host;
});

test.afterAll(async () => {
  await ctx?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function player(): Promise<Page> {
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${extId}/player.html`);
  await p.waitForLoadState('domcontentloaded');
  return p;
}

/** 直接写 IDB（与 core/db.ts schema v1 同形）。 */
async function seed(p: Page, n: number, opts: { listName: string; notes?: number; mediaHost?: string }) {
  return p.evaluate(async ({ n, listName, notes, mediaHost }) => {
    // 等播放器页的 Dexie 建好 schema（直接 open 可能抢在它之前建出空库）
    let db: IDBDatabase | null = null;
    for (let i = 0; i < 100 && !db; i++) {
      const d: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open('xhsplayer'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      if (d.objectStoreNames.contains('notes')) db = d; else { d.close(); await new Promise((r) => setTimeout(r, 100)); }
    }
    if (!db) throw new Error('schema 未就绪');
    const pid = 'pl-' + listName;
    const DIG = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    const rank = (i: number) => { let s = ''; let x = i + 1; for (let k = 0; k < 4; k++) { s = DIG[x % 62] + s; x = Math.floor(x / 62); } return 'b' + s + 'V'; };
    const total = Math.max(n, notes ?? 0);
    await new Promise<void>((res, rej) => {
      const tx = db.transaction(['notes', 'playlists', 'items', 'streams'], 'readwrite');
      tx.objectStore('playlists').put({ id: pid, name: listName, kind: 'manual', createdAt: Date.now(), updatedAt: Date.now() });
      for (let i = 0; i < total; i++) {
        const id = `${listName}${i}`;
        const key = 'xhs:' + id;
        tx.objectStore('notes').put({ key, platform: 'xhs', noteId: id, kind: 'video', title: `第 ${i + 1} 首`, author: { id: 'a', name: '作者' }, authorId: 'a', capturedAt: i, updatedAt: i, sourceCtx: 'manual' });
        if (i < n) {
          tx.objectStore('items').put({ id: `${pid}-${i}`, playlistId: pid, rank: rank(i), noteKey: key, addedAt: i });
          if (mediaHost) tx.objectStore('streams').put({ noteKey: key, expiresAt: Date.now() + 3600_000, set: { resolvedAt: Date.now(), expiresAt: Date.now() + 3600_000, streams: [{ url: `https://${mediaHost}/${id}.wav`, fallbackUrls: [], codec: 'aac', media: 'audio' }] } });
        }
      }
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    db.close();
    return pid;
  }, { n, listName: opts.listName, notes: opts.notes, mediaHost: opts.mediaHost });
}

test('DNR：扩展发起的写请求被阻断，GET 放行，平台页自身的请求不受影响（testMatchOutcome，不发请求）', async () => {
  const p = await player();
  const r = await p.evaluate(async () => {
    const t = (method: string, initiator: string) => chrome.declarativeNetRequest.testMatchOutcome({ url: 'https://www.xiaohongshu.com/api/sns/web/v1/note/like', method, type: 'xmlhttprequest', initiator });
    const blocked = async (m: string, i: string) => (await t(m, i)).matchedRules.length > 0;
    const me = location.origin;
    return { post: await blocked('post', me), put: await blocked('put', me), del: await blocked('delete', me), patch: await blocked('patch', me), get: await blocked('get', me), pagePost: await blocked('post', 'https://www.xiaohongshu.com') };
  });
  expect(r).toEqual({ post: true, put: true, del: true, patch: true, get: false, pagePost: false });
  await p.close();
});

test('手工列表 20 首列表循环：真实 IDB + 真实媒体元素，播完一轮回到第 1 首', async () => {
  const p = await player();
  await seed(p, 20, { listName: 'loop', mediaHost: 'sns-video-test.xhscdn.com' });
  await p.reload();
  await p.evaluate(() => {
    (window as unknown as { __srcs: string[] }).__srcs = [];
    document.getElementById('media')!.addEventListener('playing', (e) => (window as unknown as { __srcs: string[] }).__srcs.push((e.target as HTMLVideoElement).currentSrc));
  });
  await p.locator('#playlists li', { hasText: 'loop' }).click();
  await expect(p.locator('#items li')).toHaveCount(20);
  await p.click('#playAll');
  await p.waitForFunction(() => (window as unknown as { __srcs: string[] }).__srcs.length >= 22, null, { timeout: 120_000 });
  const srcs = await p.evaluate(() => (window as unknown as { __srcs: string[] }).__srcs);
  const ids = srcs.map((s) => /loop(\d+)\.wav/.exec(s)?.[1]).map(Number);
  expect(ids.slice(0, 22)).toEqual([...Array.from({ length: 20 }, (_, i) => i), 0, 1]);
  await expect(p.locator('#nowSub')).toContainText('/20');
  const reqs = hits.filter((h) => /xiaohongshu\.com/.test(h.url));
  expect(reqs, '列表循环期间 0 次平台页请求（全部命中缓存）').toHaveLength(0);
  await p.click('#play'); // 暂停
  await p.close();
});

function realNoteHtml(): { noteId: string; html: string } | null {
  const d = join(ROOT, 'tests', 'fixtures', 'real');
  if (!existsSync(d)) return null;
  for (const f of readdirSync(d).filter((x) => x.startsWith('b0-samples-')).sort().reverse()) {
    const items = (JSON.parse(readFileSync(join(d, f), 'utf8')) as { items: { type: string; holdout: boolean; noteId?: string; data: { note?: unknown } }[] }).items;
    const it = items.find((x) => x.type === 'note-state' && x.holdout && x.noteId);
    if (it?.noteId) return { noteId: it.noteId, html: `<!doctype html><html><body><script>window.__INITIAL_STATE__=${JSON.stringify({ note: it.data.note }).replace(/</g, '\\u003c')}</script></body></html>` };
  }
  return null;
}

test('粘贴链接 → X4 单篇解析 → 入库加入；60 s 内第二次被拒且不发出；验证页 → 熔断，之后 0 请求', async () => {
  const real = realNoteHtml();
  test.skip(!real, '缺真实样本（tests/fixtures/real/）');
  const { noteId, html } = real!;
  const p = await player();
  await p.evaluate(() => chrome.storage.local.remove('x4'));
  await p.fill('#newName', 'paste');
  await p.click('#create');
  await expect(p.locator('#listTitle')).toHaveText('paste');
  notePage = () => ({ status: 200, body: html });
  const before = hits.length;
  await p.fill('#link', `分享 https://www.xiaohongshu.com/explore/${noteId}?xsec_token=FAKE&xsec_source=pc_share 复制`);
  await p.click('#addLink');
  await expect(p.locator('#msg')).toHaveText('已加入。');
  await expect(p.locator('#items li')).toHaveCount(1);
  const sent = hits.slice(before).filter((h) => /xiaohongshu\.com/.test(h.url));
  expect(sent).toHaveLength(1);
  expect(sent[0]!.method).toBe('GET');
  expect(sent[0]!.url).toContain(`/explore/${noteId}?xsec_token=FAKE&xsec_source=pc_share`);

  // N-05：60 s 内第二篇 → 提示，不发出
  await p.fill('#link', 'https://www.xiaohongshu.com/explore/0123456789abcdef01234567');
  await p.click('#addLink');
  await expect(p.locator('#msg')).toContainText('≥ 60 s');
  expect(hits.slice(before).filter((h) => /xiaohongshu\.com/.test(h.url))).toHaveLength(1);

  // 验证页：把上次请求时刻挪到 61 s 前，笔记页返回验证页内容（Playwright 的 route 无法给扩展 fetch 模拟跨源 302，
  // 重定向分支由 tests/unit-ts/x4.test.ts 覆盖）
  await p.evaluate(async () => { const s = (await chrome.storage.local.get('x4')).x4 as { lastAt: number }; await chrome.storage.local.set({ x4: { ...s, lastAt: s.lastAt - 61_000 } }); });
  notePage = () => ({ status: 200, body: '<html><div class="red-captcha">请完成安全验证</div></html>' });
  await p.click('#addLink');
  await expect(p.locator('#msg')).toContainText('检测到验证页');
  await expect(p.locator('#breaker')).toBeVisible();
  await expect(p.locator('#breakerText')).toContainText('验证页');
  await expect(p.locator('#breakerResume')).toBeDisabled();
  const n1 = hits.filter((h) => /xiaohongshu\.com/.test(h.url)).length;
  await p.evaluate(async () => { const s = (await chrome.storage.local.get('x4')).x4 as { lastAt: number }; await chrome.storage.local.set({ x4: { ...s, lastAt: 0 } }); });
  await p.click('#addLink');
  await expect(p.locator('#msg')).toHaveText('已熔断：未发请求。');
  expect(hits.filter((h) => /xiaohongshu\.com/.test(h.url)).length, '熔断后 0 请求').toBe(n1);
  await p.evaluate(() => chrome.storage.local.remove('x4'));
  await p.close();
});

test('N-18 首屏（真实 IndexedDB）：库 50 000 项、列表 5 000 项，打开播放器到前 200 项渲染 ≤ 1.0 s（N-02）', async () => {
  const p = await player();
  const pid = await seed(p, 5000, { listName: 'big', notes: 50_000 });
  await p.evaluate((pid) => chrome.storage.local.set({ 'player.prefs': { selected: pid, audioOnly: false } }), pid);
  await p.addInitScript(() => {
    const w = window as unknown as { __firstScreenMs?: number };
    const mo = new MutationObserver(() => {
      const ol = document.getElementById('items');
      if (ol && ol.children.length >= 200 && w.__firstScreenMs === undefined) { w.__firstScreenMs = performance.now(); mo.disconnect(); }
    });
    document.addEventListener('DOMContentLoaded', () => mo.observe(document.body, { childList: true, subtree: true }));
  });
  await p.reload();
  await p.waitForFunction(() => (window as unknown as { __firstScreenMs?: number }).__firstScreenMs !== undefined, null, { timeout: 30_000 });
  const ms = await p.evaluate(() => (window as unknown as { __firstScreenMs: number }).__firstScreenMs);
  console.warn(`[N-18 real IDB] 打开播放器 → 前 200 项渲染：${ms.toFixed(0)} ms（含页面加载）`);
  await expect(p.locator('#items li')).toHaveCount(201); // 200 + 「显示更多」
  expect(ms).toBeLessThanOrEqual(1000);
  await p.close();
});

/* ---------- I2a「加入」按钮：UI 在闭合 Shadow DOM 中，经 CDP 穿透操作 ---------- */

type CdpNode = { nodeId: number; backendNodeId: number; nodeName: string; attributes?: string[]; children?: CdpNode[]; shadowRoots?: CdpNode[] };
async function shadowAct(page: Page, cls: string, fn: string, arg?: string): Promise<unknown> {
  const cdp = await page.context().newCDPSession(page);
  const { root } = (await cdp.send('DOM.getDocument', { depth: -1, pierce: true })) as { root: CdpNode };
  const found: CdpNode[] = [];
  const walk = (n: CdpNode) => {
    const a = n.attributes ?? [];
    for (let i = 0; i < a.length; i += 2) if (a[i] === 'class' && (a[i + 1] ?? '').split(/\s+/).includes(cls)) found.push(n);
    [...(n.children ?? []), ...(n.shadowRoots ?? [])].forEach(walk);
  };
  walk(root);
  if (!found.length) { await cdp.detach(); return undefined; }
  const { object } = (await cdp.send('DOM.resolveNode', { backendNodeId: found[0]!.backendNodeId })) as { object: { objectId: string } };
  const r = (await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: fn, arguments: arg === undefined ? [] : [{ value: arg }], returnByValue: true })) as { result: { value?: unknown } };
  await cdp.detach();
  return r.result.value;
}

test('I2a：笔记页点「加入」只读当前页面数据入库、0 次额外平台请求；验证页 → 内容脚本触发熔断', async () => {
  const real = realNoteHtml();
  test.skip(!real, '缺真实样本（tests/fixtures/real/）');
  const { noteId, html } = real!;
  notePage = (u) => (new URL(u).pathname.startsWith('/explore/') ? { status: 200, body: html } : { status: 200, body: '<html>验证</html>' });
  const page = await ctx.newPage();
  await page.goto(`https://www.xiaohongshu.com/explore/${noteId}?xsec_token=FAKE&xsec_source=pc_collect`);
  const afterLoad = hits.filter((h) => /xiaohongshu\.com/.test(h.url)).length; // 页面自身导航（模拟 Expert 浏览）
  await expect.poll(() => shadowAct(page, 'fab', 'function(){return !this.hidden}'), { timeout: 10_000 }).toBe(true);
  await shadowAct(page, 'main', 'function(){this.click()}');
  await expect.poll(() => shadowAct(page, 'msg', 'function(){return this.textContent}'), { timeout: 10_000 }).toContain('已入库');
  await shadowAct(page, 'row', 'function(v){this.querySelector("input").value=v}', 'i2a');
  await shadowAct(page, 'new', 'function(){this.click()}');
  await expect.poll(() => shadowAct(page, 'msg', 'function(){return this.textContent}'), { timeout: 10_000 }).toContain('已加入「i2a」');
  expect(hits.filter((h) => /xiaohongshu\.com/.test(h.url)).length, '点「加入」不发平台请求').toBe(afterLoad);

  const p = await player();
  await p.locator('#playlists li', { hasText: 'i2a' }).click();
  await expect(p.locator('#items li')).toHaveCount(1);
  const row = await p.evaluate(async (id) => {
    const db: IDBDatabase = await new Promise((res) => { const r = indexedDB.open('xhsplayer'); r.onsuccess = () => res(r.result); });
    const get = (store: string, key: string) => new Promise<unknown>((res) => { const q = db.transaction(store).objectStore(store).get(key); q.onsuccess = () => res(q.result); });
    const n = (await get('notes', 'xhs:' + id)) as { ctxToken?: string; ctxSource?: string; sourceCtx: string };
    const s = (await get('streams', 'xhs:' + id)) as { set: { streams: { url: string; codec: string }[] } };
    return { tok: n.ctxToken, src: n.ctxSource, ctx: n.sourceCtx, codecs: s.set.streams.map((x) => x.codec), https: s.set.streams.every((x) => x.url.startsWith('https://')) };
  }, noteId);
  expect(row).toEqual({ tok: 'FAKE', src: 'pc_collect', ctx: 'manual', codecs: expect.arrayContaining(['h264']), https: true });

  // 页面落到验证页 → 内容脚本上报 → SW 熔断
  await p.evaluate(() => chrome.storage.local.remove('x4'));
  await page.goto('https://www.xiaohongshu.com/website-login/captcha?redirectPath=x');
  await expect.poll(() => p.evaluate(async () => ((await chrome.storage.local.get('x4')).x4 as { breaker?: { open: boolean; reason?: string } } | undefined)?.breaker), { timeout: 10_000 }).toMatchObject({ open: true, reason: 'verify-page' });
  await expect(p.locator('#breaker')).toBeVisible();
  await p.evaluate(() => chrome.storage.local.remove('x4'));
  await page.close();
  await p.close();
});
