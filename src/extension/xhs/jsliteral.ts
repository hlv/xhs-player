/*
 * xhs/jsliteral.ts — 笔记页 HTML → window.__INITIAL_STATE__ 文本 → JSON。
 * 移植自探针 src/probe/lib/state.js（已在真实页面验证，IS-13），逻辑不变；
 * 诊断上下文（errorContext）不移植：B1 不导出解析失败样本。
 */

const STATE_MARK = 'window.__INITIAL_STATE__';

export function extractInitialStateText(html: string): string | null {
  const i = html.indexOf(STATE_MARK);
  if (i < 0) return null;
  const eq = html.indexOf('=', i + STATE_MARK.length);
  if (eq < 0) return null;
  let end = html.indexOf('</script>', eq);
  if (end < 0) end = html.length;
  let text = html.slice(eq + 1, end).trim();
  while (text.endsWith(';')) text = text.slice(0, -1).trim();
  return text || null;
}

function skipString(text: string, i: number): number {
  const q = text[i];
  let j = i + 1;
  while (j < text.length && text[j] !== q) j += text[j] === '\\' ? 2 : 1;
  return j + 1;
}

function matchClose(text: string, i: number, open: string, close: string): number {
  let depth = 0;
  for (let j = i; j < text.length; ) {
    const c = text[j];
    if (c === '"' || c === "'" || c === '`') { j = skipString(text, j); continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return j; }
    j++;
  }
  return -1;
}

function skipRegex(text: string, i: number): number {
  let j = i + 1;
  let inClass = false;
  while (j < text.length) {
    const c = text[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) { j++; break; }
    else if (c === '\n') break;
    j++;
  }
  while (j < text.length && /[a-z]/i.test(text[j] ?? '')) j++;
  return j;
}

function hasTopLevelComma(s: string): boolean {
  let depth = 0;
  for (let j = 0; j < s.length; ) {
    const c = s[j];
    if (c === '"') { j = skipString(s, j); continue; }
    if (c === '[' || c === '{' || c === '(') depth++;
    else if (c === ']' || c === '}' || c === ')') depth--;
    else if (c === ',' && depth === 0) return true;
    j++;
  }
  return false;
}

const prevSig = (out: string) => out.replace(/\s+$/, '').slice(-1);
const isValuePos = (p: string) => p === ':' || p === ',' || p === '[' || p === '(' || p === '' || p === '-';
const BARE: Record<string, string> = { undefined: 'null', NaN: 'null', Infinity: 'null' };

/**
 * JS 对象字面量 → JSON 文本（仅字符串外、值位置）：undefined/NaN/±Infinity → null；
 * new X(args) → args（空 → null，多参 → 数组）；正则、function → null；单引号串 → 双引号。
 */
export function jsLiteralToJson(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i] as string;
    if (c === '"' || c === "'") {
      const end = skipString(text, i);
      const body = text.slice(i + 1, end - 1);
      out += c === '"' ? '"' + body + '"' : '"' + body.replace(/\\'/g, "'").replace(/(^|[^\\])"/g, '$1\\"') + '"';
      i = end;
      continue;
    }
    if (c === '/' && isValuePos(prevSig(out)) && text[i + 1] !== '/' && text[i + 1] !== '*') {
      out += 'null';
      i = skipRegex(text, i);
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let k = i;
      while (k < n && /[A-Za-z0-9_$]/.test(text[k] ?? '')) k++;
      const word = text.slice(i, k);
      const prev = prevSig(out);
      if (!isValuePos(prev)) { out += word; i = k; continue; }
      if (word === 'new') {
        const m = /^\s+[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*/.exec(text.slice(k, k + 200));
        if (m) {
          const p = k + m[0].length;
          if (text[p] === '(') {
            const close = matchClose(text, p, '(', ')');
            if (close > 0) {
              const inner = jsLiteralToJson(text.slice(p + 1, close)).trim();
              out += inner === '' ? 'null' : hasTopLevelComma(inner) ? '[' + inner + ']' : inner;
              i = close + 1;
              continue;
            }
          } else {
            out += 'null';
            i = p;
            continue;
          }
        }
      }
      if (word === 'function') {
        const b = text.indexOf('{', k);
        const bc = b >= 0 ? matchClose(text, b, '{', '}') : -1;
        if (bc > 0) { out += 'null'; i = bc + 1; continue; }
      }
      if (Object.prototype.hasOwnProperty.call(BARE, word)) {
        if (prev === '-') out = out.replace(/-\s*$/, '');
        out += BARE[word];
      } else {
        out += word;
      }
      i = k;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export type ParseResult = { ok: true; state: unknown } | { ok: false; error: string };

export function parseInitialState(html: string): ParseResult {
  const text = extractInitialStateText(html);
  if (text == null) return { ok: false, error: 'no-state' };
  try {
    return { ok: true, state: JSON.parse(jsLiteralToJson(text)) };
  } catch (e) {
    return { ok: false, error: 'state-json:' + (e instanceof Error ? e.message : 'parse').slice(0, 80) };
  }
}
