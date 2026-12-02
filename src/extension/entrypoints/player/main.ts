/*
 * player/main.ts — 扩展页播放器（C-I1a 库视图 / C-I1b 正在播放 / C-I1c 队列 / C-I1d 列表编辑）。
 * 手工建、删、重命名列表；添加（粘贴链接）、删除、调整顺序；播放、暂停、上一首、下一首；仅音频开关。
 * 平台请求只发生在：粘贴链接加入、播放前流地址过期重解析——都经 X4.acquire()（R-2）。
 */
import { browser } from 'wxt/browser';
import { XpDb } from '../../core/db';
import { Library } from '../../core/library';
import { cooldownLeftMs, MIN_GAP_MS, resumeBreaker, storageStore, webLock, type X4Deps } from '../../net/x4';
import { syncStep } from '../../player/avsync';
import { PlayerController, type MediaPort, type View } from '../../player/controller';
import { buildNoteUrl, isPlatformMediaUrl, parseNoteLink, stableCoverUrl } from '../../xhs/adapter';
import { exportPlaylists, importLibrary, parseExport } from '../../core/transfer';
import { resolveNote } from '../../xhs/resolve';
import { noteKey, parseNoteKey, type BreakerState, type NoteKey } from '../../../shared/types';
import type { NoteRow } from '../../core/db';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const lib = new Library(new XpDb());
const x4: X4Deps = { store: storageStore(browser.storage.local), lock: webLock };
const PREF_KEY = 'player.prefs';

/* ---------- 媒体端口 ---------- */

const video = $<HTMLVideoElement>('media');
let pendingSeek: number | null = null;
video.addEventListener('loadedmetadata', () => { if (pendingSeek !== null) { video.currentTime = pendingSeek; pendingSeek = null; } });
const media: MediaPort = {
  setSrc(url) {
    pendingSeek = null;
    if (url) video.src = url;
    else { video.removeAttribute('src'); video.load(); }
  },
  play: () => video.play(),
  pause: () => video.pause(),
  get currentTime() { return video.currentTime; },
  set currentTime(t) { if (video.readyState >= 1) video.currentTime = t; else pendingSeek = t; },
  setSideAudio: (urls) => setSide(urls),
};

/* ---------- 伴随音轨（高音质：静音视频 + 独立 AAC，音频跟随视频时钟，策略见 player/avsync.ts） ---------- */

/** 伴随音轨缓冲超过此时长仍未恢复 → 放弃，退回视频内置音轨。 */
const SIDE_HOLD_MAX_MS = 5000;
const side = new Audio();
side.preload = 'auto';
let sideUrls: string[] = [];
let sideIdx = 0;
let sideFailed = false;
/** 音频缓冲时临时暂停视频等它；此期间视频的 pause 事件不当作用户暂停。 */
let holding = false;
let holdTimer: ReturnType<typeof setTimeout> | undefined;
const sideOn = () => sideUrls.length > 0 && !sideFailed;
const wantPlay = () => { const st = ctl.view().state; return st === 'playing' || st === 'buffering'; };

function clearSideSrc() { side.pause(); side.removeAttribute('src'); side.load(); side.playbackRate = 1; }
function sideStart() {
  if (!sideOn()) return;
  if (Math.abs(side.currentTime - video.currentTime) > 0.04) side.currentTime = video.currentTime;
  side.playbackRate = 1;
  side.play().catch(() => { /* 错误经 error 事件处理 */ });
}
function release() {
  if (!holding) return;
  holding = false;
  clearTimeout(holdTimer);
  if (wantPlay()) video.play().catch(() => {});
}
function sideGiveUp(why: string) {
  sideFailed = true;
  clearSideSrc();
  video.muted = false;
  release();
  say(why, true);
  renderNow(ctl.view());
}
function setSide(urls: string[] | null) {
  sideUrls = urls ?? [];
  sideIdx = 0;
  sideFailed = false;
  release();
  if (sideUrls.length) {
    side.src = sideUrls[0] as string;
    video.muted = true;
    side.currentTime = video.currentTime;
    if (!video.paused) sideStart();
  } else {
    clearSideSrc();
    video.muted = false;
  }
}

video.addEventListener('playing', sideStart);
video.addEventListener('waiting', () => { if (!holding) side.pause(); });
video.addEventListener('ended', () => side.pause());
video.addEventListener('pause', () => { if (!holding) side.pause(); });
video.addEventListener('seeking', () => { if (sideOn()) side.currentTime = video.currentTime; });
video.addEventListener('timeupdate', () => {
  if (!sideOn() || holding || video.paused || side.paused) return;
  const a = syncStep(side.currentTime - video.currentTime);
  if (a.seek) side.currentTime = video.currentTime;
  if (side.playbackRate !== a.rate) side.playbackRate = a.rate;
});
side.addEventListener('waiting', () => {
  // 视频自己在定位 / 缓冲时不扣留：等视频 playing 后 sideStart 再对齐（避免两边互等）
  if (!sideOn() || video.paused || video.seeking || video.readyState < 3 || holding) return;
  holding = true;
  video.pause();
  ctl.onWaiting();
  holdTimer = setTimeout(() => sideGiveUp('高音质音轨缓冲过久，已退回视频内置音轨。'), SIDE_HOLD_MAX_MS);
});
side.addEventListener('playing', () => {
  if (holding) release();
  else if (!wantPlay() || video.paused) side.pause();
});
side.addEventListener('error', () => {
  if (!side.getAttribute('src') || !sideOn()) return;
  if (++sideIdx < sideUrls.length) {
    side.src = sideUrls[sideIdx] as string;
    side.currentTime = video.currentTime;
    if (!video.paused) sideStart();
  } else sideGiveUp('高音质音轨不可用，已退回视频内置音轨。');
});

/* ---------- 控制器 ---------- */

const ctl = new PlayerController({
  media,
  getCached: (k) => lib.streams.getFresh(k),
  invalidate: (k) => lib.streams.invalidate(k),
  async resolve(k, signal) {
    const ref = await lib.notes.get(k);
    const id = parseNoteKey(k);
    if (!ref || !id) return { ok: false, error: 'gone', detail: 'not-in-library' };
    const t: { noteId: string; xsecToken?: string; xsecSource?: string } = { noteId: id.noteId };
    if (ref.ctxToken) t.xsecToken = ref.ctxToken;
    if (ref.ctxSource) t.xsecSource = ref.ctxSource;
    // 播放前按需：愿意等满一个间隔（N-05：60 s），切歌即中止
    const r = await resolveNote(t, ref.sourceCtx, x4, { maxWaitMs: 60_000, signal });
    if (!r.ok) return r;
    await lib.ingest({ ...r.ref, sourceCtx: ref.sourceCtx, capturedAt: ref.capturedAt }, r.streams);
    void renderItems(); // 去掉该行的「需重新获取」标记
    return { ok: true, streams: r.streams };
  },
  onChange: (v) => renderNow(v),
});

video.addEventListener('playing', () => ctl.onPlaying());
video.addEventListener('waiting', () => ctl.onWaiting());
video.addEventListener('ended', () => { void ctl.onEnded(); });
video.addEventListener('error', () => { if (video.getAttribute('src')) void ctl.onMediaError(); });
video.addEventListener('pause', () => { if (!holding && !video.ended && ctl.view().state === 'playing') ctl.pause(); });

/* ---------- 进度条 ---------- */

const seek = $<HTMLInputElement>('seek');
let seeking = false;
function fmt(sec: number) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec % 60), m = Math.floor(sec / 60) % 60, h = Math.floor(sec / 3600);
  return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m)) + ':' + String(s).padStart(2, '0');
}
function renderTime() {
  const d = video.duration;
  const ok = isFinite(d) && d > 0;
  seek.disabled = !ok;
  if (!seeking) seek.value = ok ? String(Math.round((video.currentTime / d) * 1000)) : '0';
  $('tCur').textContent = fmt(seeking && ok ? (Number(seek.value) / 1000) * d : video.currentTime);
  $('tDur').textContent = ok ? fmt(d) : '0:00';
}
for (const ev of ['timeupdate', 'durationchange', 'loadedmetadata', 'emptied']) video.addEventListener(ev, renderTime);
seek.addEventListener('input', () => { seeking = true; renderTime(); });
seek.addEventListener('change', () => {
  seeking = false;
  const d = video.duration;
  if (isFinite(d) && d > 0) video.currentTime = (Number(seek.value) / 1000) * d;
  renderTime();
});

/* ---------- 状态 ---------- */

let selected: string | null = null; // 当前查看的列表
let playingList: string | null = null; // 正在播放的列表
let lastCurrent: NoteKey | null = null;
let lastPf: NoteKey | null = null; // 上次渲染时的预取曲目
let lastCtlMsg = ''; // 上次渲染时的当前曲（换曲才滚动）
let rows: { itemId: string; key: NoteKey; note: NoteRow | undefined }[] = [];
/** 首屏 200 项（N-02 口径），「显示更多」每次再加 200。 */
const PAGE = 200;
let shown = PAGE;
const titles = new Map<NoteKey, NoteRow | undefined>();
/** 原帖地址（带分享参数，否则平台多半拦下）：用户点开的是自己的普通标签页，不经 X4、不算扩展请求。 */
const noteUrl = (n: NoteRow) => buildNoteUrl(n.noteId, n.ctxToken, n.ctxSource);
/** 1×1 透明图：封面加载失败时显示占位底色（去掉 src 会出现「破图」图标）。 */
const BLANK_IMG = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function say(t: string, err = false) {
  const m = $('msg');
  m.textContent = t;
  m.classList.toggle('err', err);
}

function errText(e: unknown) { return e instanceof Error ? e.message : String(e); }

async function savePrefs() {
  try { await browser.storage.local.set({ [PREF_KEY]: { selected, audioOnly: ctl.view().audioOnly, hq: ctl.view().hq } }); } catch { /* 偏好丢失无害 */ }
}

/* ---------- 渲染 ---------- */

function renderNow(v: View) {
  const n = v.current ? titles.get(v.current) : undefined;
  if (v.current && !titles.has(v.current)) {
    const key = v.current;
    titles.set(key, undefined);
    void lib.notes.get(key).then((row) => { titles.set(key, row); renderNow(ctl.view()); });
  }
  $('nowTitle').textContent = v.current ? (n?.title ?? v.current) : '未在播放';
  const open = $<HTMLAnchorElement>('openNote');
  open.hidden = !(v.current && n);
  if (v.current && n && open.href !== noteUrl(n)) open.href = noteUrl(n);
  const stateZh: Record<string, string> = { idle: '空闲', resolving: '解析中', buffering: '缓冲中', playing: '播放中', paused: '已暂停', ended: '已结束', error: '出错', skipping: '跳过中' };
  $('nowSub').textContent = v.current ? `${n?.author.name ?? ''} · ${stateZh[v.state] ?? v.state} · ${v.index + 1}/${v.length}${v.stream ? ' · ' + streamLabel(v) : ''}` : '';
  $('play').textContent = v.state === 'playing' || v.state === 'buffering' || v.state === 'resolving' ? '⏸' : '▶';
  const stage = $('stage');
  const audio = v.audioOnly || v.stream?.media === 'audio';
  const cover = v.current && n?.cover ? goodCover(n.cover) : undefined;
  stage.classList.toggle('empty', !v.current);
  stage.classList.toggle('audio', audio);
  stage.classList.toggle('hasCover', !!cover);
  $('backdrop').style.backgroundImage = cover ? `url("${cover.replace(/["\\]/g, '')}")` : '';
  const img = $<HTMLImageElement>('stageCover');
  img.hidden = !(audio && cover);
  if (audio && cover && img.src !== cover) img.src = cover;
  renderWait(v);
  renderSession(v, n, cover);
  if (v.prefetching !== lastPf) { lastPf = v.prefetching; void renderItems(); } // 预取开始 / 结束（含判坏）刷新标记
  // 控制器消息：变化才写；清空时只清自己写的那条（不抹掉加入链接等其他提示）
  if (v.message !== lastCtlMsg) {
    if (v.message) say(v.message, /失败|暂停|熔断/.test(v.message));
    else if ($('msg').textContent === lastCtlMsg) say('');
    lastCtlMsg = v.message;
  }
  for (const li of Array.from(document.querySelectorAll<HTMLLIElement>('#items li'))) li.classList.toggle('cur', playingList === selected && li.dataset.key === v.current);
  // 换曲时把当前项滚进视野（只在列表可见且确实换了曲时）
  if (v.current !== lastCurrent) {
    lastCurrent = v.current;
    document.querySelector<HTMLLIElement>('#items li.cur')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

/**
 * 舞台封面：先试无签名地址、再试原地址，都加载失败则不显示（不出现「破图」图标）。
 * 结果按原地址缓存；未决时返回 undefined，加载完成后重绘。
 */
const coverOk = new Map<string, string | null>();
function goodCover(raw: string): string | undefined {
  const hit = coverOk.get(raw);
  if (hit !== undefined) return hit ?? undefined;
  coverOk.set(raw, null);
  const tryLoad = (u: string) => new Promise<boolean>((res) => { const im = new Image(); im.referrerPolicy = 'no-referrer'; im.onload = () => res(im.naturalWidth > 0); im.onerror = () => res(false); im.src = u; });
  void (async () => {
    for (const u of [...new Set([stableCoverUrl(raw), raw])]) if (await tryLoad(u)) { coverOk.set(raw, u); renderNow(ctl.view()); return; }
  })();
  return undefined;
}

/* 重新获取地址时的等待提示：N-05 间隔由 X4 的 lastAt 推算剩余秒数 */
let x4LastAt: number | undefined;
let waitTick: ReturnType<typeof setInterval> | undefined;
let waitSince = 0;
function renderWait(v: View) {
  const on = v.state === 'resolving' && !!v.current;
  $('stageWait').hidden = !on;
  if (!on) { clearInterval(waitTick); waitTick = undefined; waitSince = 0; return; }
  if (!waitSince) waitSince = Date.now();
  // lastAt 晚于开始等待 = 本次请求已发出（X4 先记账再发），不再倒计时
  const sent = x4LastAt !== undefined && x4LastAt >= waitSince - 1000;
  const left = sent || x4LastAt === undefined ? 0 : Math.ceil((x4LastAt + MIN_GAP_MS - Date.now()) / 1000);
  $('stageWaitText').textContent = left > 0
    ? `播放地址已过期，正在排队重新获取\n约 ${left} 秒（两次请求需间隔 60 秒，防风控）`
    : '播放地址已过期，正在重新获取…';
  ($('stageWaitText') as HTMLElement).style.whiteSpace = 'pre-line';
  waitTick ??= setInterval(() => renderWait(ctl.view()), 1000);
}

const kbps = (b?: number) => (b ? ` ${Math.round(b / 1000)} kbps` : '');
function streamLabel(v: View): string {
  const s = v.stream;
  if (!s) return '';
  if (s.media === 'audio') return 'AAC 音频' + kbps(s.bitrate);
  return v.sideAudio && sideOn() ? 'H.264 视频 + 高音质 AAC' + kbps(v.sideAudio.bitrate) : 'H.264 视频（内置音轨）';
}

async function renderLists() {
  const ps = await lib.playlists.list();
  const ul = $('playlists');
  ul.textContent = '';
  for (const p of ps) {
    const li = document.createElement('li');
    li.className = p.id === selected ? 'sel' : '';
    const name = document.createElement('span');
    name.textContent = p.name;
    const c = document.createElement('span');
    c.textContent = String(p.count);
    li.append(name, c);
    li.onclick = () => { selected = p.id; shown = PAGE; void savePrefs(); void refresh(); };
    ul.append(li);
  }
  if (selected && !ps.some((p) => p.id === selected)) selected = null;
}

/** 渲染代次：并发调用时只让最后一次落 DOM（否则两次都清空再各自追加 → 行重复）。 */
let itemsGen = 0;
async function renderItems() {
  const gen = ++itemsGen;
  const has = selected !== null;
  for (const id of ['playAll', 'share', 'rename', 'remove', 'addLink']) $<HTMLButtonElement>(id).disabled = !has;
  const ol = $('items');
  if (!selected) { ol.textContent = ''; $('listTitle').textContent = '（选择一个列表）'; rows = []; return; }
  const p = await lib.playlists.get(selected);
  $('listTitle').textContent = p ? p.name : '';
  const total = await lib.playlists.count(selected);
  const items = await lib.playlists.items(selected, 0, shown);
  const notes = await lib.notes.bulkGet(items.map((i) => i.noteKey));
  const nowMs = Date.now();
  const fresh = (await lib.db.streams.bulkGet(items.map((i) => i.noteKey))).map((s) => !!s && nowMs < s.expiresAt);
  if (gen !== itemsGen) return; // 已有更新的一次渲染
  const frag = document.createDocumentFragment();
  rows = items.map((it, i) => ({ itemId: it.id, key: it.noteKey, note: notes[i] }));
  rows.forEach((r) => titles.set(r.key, r.note));
  const cur = ctl.view().current;
  rows.forEach((r, i) => {
    const li = document.createElement('li');
    li.dataset.key = r.key;
    if (playingList === selected && r.key === cur) li.className = 'cur';
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = String(i + 1);
    const th = document.createElement('img');
    th.className = 'thumb';
    th.alt = '';
    th.loading = 'lazy';
    th.decoding = 'async';
    th.title = '播放这一首';
    // 库里旧行存的是签名地址（会过期）：渲染时统一换成无签名形式
    const raw = r.note?.cover;
    if (raw) th.src = stableCoverUrl(raw);
    // 无签名地址失败 → 再试原地址一次 → 仍失败退回占位底色
    th.onerror = () => { if (raw && th.src !== raw && !th.dataset.retried) { th.dataset.retried = '1'; th.src = raw; } else if (!th.src.startsWith('data:')) th.src = BLANK_IMG; };
    th.onclick = () => void playFrom(i);
    const t = document.createElement('div');
    t.className = 't';
    t.title = '播放这一首';
    const tt = document.createElement('div');
    tt.textContent = r.note?.title ?? r.key;
    const a = document.createElement('div');
    a.className = 'a';
    a.textContent = r.note ? [r.note.author.name, r.note.durationMs ? fmt(r.note.durationMs / 1000) : '', r.note.kind !== 'video' ? r.note.kind : ''].filter(Boolean).join(' · ') : '（库中无此笔记）';
    const pv = ctl.view();
    const mark = ctl.isBad(r.key) ? ['✕ 不可播放 · 自动跳过', '本次打开期间判定为不可播放（已删除 / 无可播放流），自动换曲时跳过；点它可重试', 'bad']
      : pv.prefetching === r.key ? ['⟳ 预取中…', '正在后台提前获取播放地址', '']
      : !fresh[i] ? ['⟳ 需重新获取', '流地址 84 h 有效；过期后自动重新获取（播放中会提前预取后面的歌），两次请求间隔 ≥ 60 s', ''] : null;
    if (mark) {
      const x = document.createElement('span');
      x.className = 'x' + (mark[2] ? ' ' + mark[2] : '');
      x.textContent = mark[0] as string;
      x.title = mark[1] as string;
      a.append(x);
    }
    t.append(tt, a);
    t.onclick = () => void playFrom(i);
    const ops = document.createElement('div');
    ops.className = 'ops';
    const mk = (label: string, title: string, fn: () => Promise<void>, disabled = false) => {
      const b = document.createElement('button');
      b.textContent = label; b.title = title; b.disabled = disabled;
      b.onclick = () => { fn().then(refresh, (e) => say(errText(e), true)); };
      return b;
    };
    if (r.note) {
      const o = document.createElement('a');
      o.className = 'open';
      o.textContent = '↗';
      o.title = '在新标签页打开小红书原帖';
      o.href = noteUrl(r.note);
      o.target = '_blank';
      o.rel = 'noopener noreferrer';
      ops.append(o);
    }
    ops.append(
      mk('↑', '上移', () => lib.playlists.move(r.itemId, i - 1), i === 0),
      mk('↓', '下移', () => lib.playlists.move(r.itemId, i + 1), i === rows.length - 1),
      mk('✕', '从列表删除', () => lib.playlists.removeItem(r.itemId)),
    );
    li.append(n, th, t, ops);
    frag.append(li);
  });
  if (total > rows.length) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.textContent = `显示更多（${rows.length}/${total}）`;
    b.onclick = () => { shown += PAGE; void renderItems(); };
    li.append(b);
    frag.append(li);
  }
  ol.replaceChildren(frag);
}

async function refresh() {
  await renderLists();
  await renderItems();
  if (playingList) ctl.sync(await lib.playlists.keys(playingList));
  renderNow(ctl.view());
}

async function playFrom(i: number) {
  if (!selected) return;
  playingList = selected;
  await ctl.start(await lib.playlists.keys(selected), i);
}

/* ---------- 熔断横幅 ---------- */

let breaker: BreakerState = { open: false };
function renderBreaker() {
  const left = cooldownLeftMs(breaker, Date.now());
  $('breaker').hidden = !breaker.open;
  if (!breaker.open) return;
  $('breakerText').textContent = `检测到${breaker.reason === 'login-page' ? '登录页' : '验证页'}（${new Date(breaker.at ?? 0).toLocaleString()}），已停止全部小红书请求；已缓存的曲目仍可播放。` +
    (left > 0 ? ` 冷却剩余 ${(left / 3600_000).toFixed(2)} h（N-58）。` : ' 冷却已满。');
  $<HTMLButtonElement>('breakerResume').disabled = left > 0;
}
async function loadBreaker() { const s = await x4.store.get(); breaker = s.breaker; x4LastAt = s.lastAt; renderBreaker(); }
setInterval(renderBreaker, 30_000);

/* ---------- 事件 ---------- */

$('create').onclick = async () => {
  const inp = $<HTMLInputElement>('newName');
  try { selected = await lib.playlists.create(inp.value); inp.value = ''; await savePrefs(); await refresh(); } catch (e) { say(errText(e), true); }
};
$('rename').onclick = async () => {
  if (!selected) return;
  const p = await lib.playlists.get(selected);
  const name = prompt('新名称', p?.name ?? '');
  if (name === null) return;
  try { await lib.playlists.rename(selected, name); await refresh(); } catch (e) { say(errText(e), true); }
};
$('remove').onclick = async () => {
  if (!selected) return;
  const p = await lib.playlists.get(selected);
  if (!confirm(`删除列表「${p?.name ?? ''}」？（笔记仍留在库中）`)) return;
  if (playingList === selected) { ctl.stop(); playingList = null; }
  await lib.playlists.remove(selected);
  selected = null;
  await savePrefs();
  await refresh();
};
$('playAll').onclick = () => void playFrom(0);
$('stage').onclick = () => $('play').click();
$('prev').onclick = () => void ctl.prev();
$('next').onclick = () => void ctl.next();
$('play').onclick = () => {
  const s = ctl.view().state;
  if (s === 'playing' || s === 'buffering' || s === 'resolving') ctl.pause();
  else if (ctl.view().length) void ctl.resume();
  else void playFrom(0);
};

/* ---------- 系统媒体会话：标签页标题、系统「正在播放」（含菜单栏/锁屏小组件）、键盘媒体键 ----------
 * 高音质时视频静音、声音来自独立的 Audio 元素，Chrome 默认的媒体键处理只作用于其中一个元素，两者状态会错开；
 * 所以显式接管全部动作，统一走控制器。 */
const ms: MediaSession | null = 'mediaSession' in navigator ? navigator.mediaSession : null;
let msMetaKey = '';
function renderSession(v: View, n: NoteRow | undefined, cover: string | undefined) {
  const title = v.current ? (n?.title || '（无标题）') : '';
  const artist = n?.author.name ?? '';
  document.title = v.current ? (artist ? `${title} · ${artist}` : title) : 'XHS Player';
  if (!ms) return;
  const art = cover ?? (n?.cover ? stableCoverUrl(n.cover) : '');
  const key = `${v.current}\u0000${title}\u0000${artist}\u0000${art}`;
  if (key !== msMetaKey) {
    msMetaKey = key;
    ms.metadata = v.current ? new MediaMetadata({ title, artist, album: 'XHS Player', artwork: art ? [{ src: art }] : [] }) : null;
  }
  const playing = v.state === 'playing' || v.state === 'buffering' || v.state === 'resolving';
  ms.playbackState = !v.current ? 'none' : playing ? 'playing' : 'paused';
}
function sessionPosition() {
  if (!ms?.setPositionState) return;
  const d = video.duration;
  try {
    if (isFinite(d) && d > 0) ms.setPositionState({ duration: d, position: Math.min(Math.max(video.currentTime, 0), d), playbackRate: 1 });
    else ms.setPositionState();
  } catch { /* 个别浏览器不支持清空 */ }
}
for (const ev of ['durationchange', 'seeked', 'playing', 'pause', 'emptied']) video.addEventListener(ev, sessionPosition);
if (ms) {
  const on = (a: MediaSessionAction, h: MediaSessionActionHandler) => { try { ms.setActionHandler(a, h); } catch { /* 该动作不受支持 */ } };
  on('play', () => { if (ctl.view().length) void ctl.resume(); else if (selected) void playFrom(0); });
  on('pause', () => ctl.pause());
  on('stop', () => ctl.pause());
  on('previoustrack', () => void ctl.prev());
  on('nexttrack', () => void ctl.next());
  on('seekto', (d) => { if (d.seekTime !== undefined && isFinite(video.duration)) video.currentTime = Math.min(d.seekTime, video.duration); });
  on('seekbackward', (d) => { video.currentTime = Math.max(0, video.currentTime - (d.seekOffset ?? 10)); });
  on('seekforward', (d) => { if (isFinite(video.duration)) video.currentTime = Math.min(video.duration, video.currentTime + (d.seekOffset ?? 10)); });
}

/* ---------- 单个列表的导出（备份 / 分享）与导入（格式见 core/transfer.ts） ---------- */

function download(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = [...name].map((c) => (c < ' ' || '\\/:*?"<>|'.includes(c) ? '_' : c)).join('');
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
$('share').onclick = async () => {
  if (!selected) return;
  try {
    const f = await exportPlaylists(lib, [selected]);
    const name = f.playlists[0]?.name ?? '列表';
    download(`XHS-Player-${name}.xhsplayer.json`, f);
    say(`已导出「${name}」（${f.noteRefs.length} 首），文件在浏览器的下载目录里。可自己留作备份，或发给朋友：对方在左栏点「导入列表…」选择它即可。文件含分享参数，等同分享链接，只发给信任的人。`);
  } catch (e) { say('导出失败：' + errText(e), true); }
};
$('import').onclick = () => $<HTMLInputElement>('importFile').click();
$<HTMLInputElement>('importFile').onchange = async (e) => {
  const inp = e.target as HTMLInputElement;
  const file = inp.files?.[0];
  inp.value = '';
  if (!file) return;
  try {
    const r = await importLibrary(lib, parseExport(await file.text()), { acceptUrl: isPlatformMediaUrl });
    const parts: string[] = [];
    if (r.created.length) parts.push(`新建 ${r.created.length} 个列表：${r.created.map((c) => `「${c.name}」${c.count} 首`).join('、')}`);
    if (r.skipped.length) parts.push(`${r.skipped.length} 个列表已存在且内容相同，跳过`);
    if (r.notesAdded) parts.push(`新增 ${r.notesAdded} 首笔记`);
    if (r.streamsAdded) parts.push(`${r.streamsAdded} 首带可用播放地址，可直接播放`);
    if (r.dropped) parts.push(`${r.dropped} 条无效条目已忽略`);
    say('导入完成：' + (parts.join('；') || '没有新内容') + '。');
    if (r.created[0]) { selected = r.created[0].id; shown = PAGE; await savePrefs(); }
    await refresh();
  } catch (err) { say('导入失败：' + errText(err), true); }
};

$<HTMLInputElement>('hq').onchange = async (e) => {
  await ctl.setHq((e.target as HTMLInputElement).checked);
  await savePrefs();
};
$<HTMLInputElement>('audioOnly').onchange = async (e) => {
  await ctl.setAudioOnly((e.target as HTMLInputElement).checked);
  await savePrefs();
};

let adding = false;
$('addLink').onclick = async () => {
  if (!selected || adding) return;
  const inp = $<HTMLInputElement>('link');
  const link = parseNoteLink(inp.value);
  if (!link) { say('不是可识别的笔记链接（需要 www.xiaohongshu.com/explore/… 或 /discovery/item/…；短链请先在浏览器打开后复制地址栏）。', true); return; }
  const key = noteKey('xhs', link.noteId);
  const pid = selected;
  adding = true;
  $<HTMLButtonElement>('addLink').disabled = true;
  try {
    const cached = await lib.streams.getFresh(key);
    if (!cached) {
      say('正在解析这一篇…');
      const r = await resolveNote(link, 'link', x4, { maxWaitMs: 0 }); // 不排队：间隔未到直接提示
      if (!r.ok) {
        if (r.detail === 'rate-limited') say(`两次解析需间隔 ≥ 60 s（N-05），请 ${Math.ceil((r.retryAfterMs ?? 0) / 1000)} s 后再试。`, true);
        else if (r.detail === 'verify-page' || r.detail === 'login-page') say(`检测到${r.detail === 'verify-page' ? '验证页' : '登录页'}：已熔断，停止全部小红书请求（冷却 4 h，N-58）。请告知 Agent。`, true);
        else if (r.detail === 'breaker-open') say('已熔断：未发请求。', true);
        else say(`解析失败：${r.error}（${r.detail}）`, true);
        await loadBreaker();
        return;
      }
      if (!r.streams) { say(r.ref.kind === 'image' ? '图文笔记没有可播放的音视频，未加入。' : '没有找到可播放的流，未加入。', true); return; }
      await lib.ingest(r.ref, r.streams);
    } else if (!(await lib.notes.get(key))) {
      say('库中缺少该笔记元数据。', true);
      return;
    }
    const a = await lib.playlists.addNote(pid, key);
    inp.value = '';
    say(a.added ? '已加入。' : '列表里已有这篇。');
    await refresh();
  } catch (e) {
    say(errText(e), true);
  } finally {
    adding = false;
    $<HTMLButtonElement>('addLink').disabled = selected === null;
  }
};

$('breakerResume').onclick = async () => {
  if (!confirm('冷却已满。确认已与 Agent 商定、恢复向小红书发送请求？')) return;
  try { breaker = await resumeBreaker(x4); renderBreaker(); say('已恢复。'); } catch (e) { say(errText(e), true); }
};

browser.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.x4) void loadBreaker();
});
browser.runtime.onMessage.addListener((msg) => {
  if ((msg as { type?: string } | null)?.type === 'library.changed') void refresh();
});
window.addEventListener('beforeunload', (e) => { if (ctl.view().state === 'playing') e.preventDefault(); });

/* ---------- 启动 ---------- */

(async () => {
  try {
    const p = (await browser.storage.local.get(PREF_KEY))[PREF_KEY] as { selected?: string | null; audioOnly?: boolean; hq?: boolean } | undefined;
    if (p?.hq === false) { $<HTMLInputElement>('hq').checked = false; await ctl.setHq(false); }
    if (p?.selected) selected = p.selected;
    if (p?.audioOnly) { $<HTMLInputElement>('audioOnly').checked = true; await ctl.setAudioOnly(true); }
  } catch { /* 无偏好 */ }
  await loadBreaker();
  await refresh();
})();
