/*
 * xhs/classify.ts — 验证页 / 登录页 / 已删除 / 布局变化判别（熔断输入，R-10）。
 * 移植自探针 src/probe/lib/classify.js（IS-12、IS-13 已修）。特征与状态码为〔估〕；宁可误熔断，不可漏熔断。
 */

export type PageClass = 'ok' | 'verify' | 'login' | 'gone' | 'http' | 'layout';

const VERIFY_STATUS = [461, 471]; // 〔估〕社区描述的验证码状态码
const VERIFY_PATH_RE = /website-login\/captcha|captcha|\/verify|security-verification|\/sec\//i;
const LOGIN_PATH_RE = /website-login|\/login/i;
const VERIFY_HTML_RE = /安全验证|请完成验证|验证码|滑块|拖动.{0,6}完成|captcha|verifyType|verify-container|red-captcha/i;
const LOGIN_HTML_RE = /扫码登录|手机号登录|登录后查看|请先登录|login-container|login-modal/i;
const GONE_HTML_RE = /笔记不存在|当前笔记暂时无法浏览|内容已被删除|该内容已删除|页面不见了/;

function pathOf(u: string): string {
  try { return new URL(u).pathname; } catch { return ''; }
}

export function isVerifyPath(path: string): boolean { return VERIFY_PATH_RE.test(path); }
/** IS-13：登录流程接口（/login/qrcode/status 轮询）不是页面；这里只判页面路径。 */
export function isLoginPagePath(path: string): boolean { return /^\/website-login\//i.test(path) && !isVerifyPath(path); }

export function classifyNotePage(r: { status: number; finalUrl?: string; redirected?: boolean; html?: string }): PageClass {
  const status = r.status | 0;
  const html = r.html ?? '';
  const p = pathOf(r.finalUrl ?? '');
  if (VERIFY_STATUS.includes(status)) return 'verify';
  if (p && VERIFY_PATH_RE.test(p)) return 'verify';
  if (p && LOGIN_PATH_RE.test(p)) return 'login';
  if (r.redirected && p && !/^\/(explore|discovery\/item)\//.test(p)) {
    if (/\/404/.test(p)) return 'gone';
    if (!/^\/?$/.test(p) && !/^\/explore\/?$/.test(p)) return 'verify'; // 被带离笔记页且路径未知：保守按验证
  }
  if (html.includes('window.__INITIAL_STATE__')) return 'ok';
  if (VERIFY_HTML_RE.test(html)) return 'verify';
  if (LOGIN_HTML_RE.test(html)) return 'login';
  if (status === 404 || GONE_HTML_RE.test(html)) return 'gone';
  if (status >= 400 || status === 0) return 'http';
  return 'layout';
}

export function classifyMissingNote(html: string): 'gone' | 'layout' {
  return GONE_HTML_RE.test(html) ? 'gone' : 'layout';
}

/** B1 口径：扩展只走 V1；V1 在 B0 13/13 成功，故验证页与登录页都熔断（会话已失效或被风控）。 */
export function tripsBreaker(cls: PageClass): boolean {
  return cls === 'verify' || cls === 'login';
}

/** URL 去 query（日志与消息里只留 origin + path，不带 xsec_token）。 */
export function stripQuery(url: string): string {
  try { const u = new URL(url); return u.origin + u.pathname; } catch { return String(url).split(/[?#]/)[0] ?? ''; }
}
