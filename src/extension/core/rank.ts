/*
 * core/rank.ts — 分数索引（U-K1b：插入不重排全表）。
 * 键 = base62 字符串（ASCII 序 0-9 < A-Z < a-z），不以 '0' 结尾；字典序即列表顺序。
 *  - rankBetween(a, b)：a < 结果 < b（a='' 表示最前，b=null 表示最后）；用于插入与移动。
 *  - rankAfter(last)：末尾追加，定长递增（5 位起，≈ 1 470 万次追加不变长），避免反复取中点导致键膨胀。
 */
export const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const FIRST_RANK = 'a0001';

function check(k: string): void {
  if (k.endsWith('0')) throw new Error('rank: trailing zero');
  for (const c of k) if (!DIGITS.includes(c)) throw new Error('rank: bad digit');
}

function mid(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + mid(a.slice(n), b.slice(n));
  }
  const da = a ? DIGITS.indexOf(a[0] as string) : 0;
  const db = b !== null ? DIGITS.indexOf(b[0] as string) : DIGITS.length;
  if (db - da > 1) return DIGITS[Math.round((da + db) / 2)] as string;
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return (DIGITS[da] as string) + mid(a.slice(1), null);
}

export function rankBetween(a: string, b: string | null): string {
  if (a) check(a);
  if (b !== null) {
    check(b);
    if (a >= b) throw new Error('rank: a >= b');
  }
  return mid(a, b);
}

/** 末尾追加：按 base62 定长 +1（跳过以 '0' 结尾的值）；全 'z' 时退回中点法。 */
export function rankAfter(last: string | null | undefined): string {
  if (!last) return FIRST_RANK;
  check(last);
  const d = [...last].map((c) => DIGITS.indexOf(c));
  for (;;) {
    let i = d.length - 1;
    while (i >= 0 && d[i] === DIGITS.length - 1) { d[i] = 0; i--; }
    if (i < 0) return rankBetween(last, null);
    d[i] = (d[i] as number) + 1;
    if (d[d.length - 1] !== 0) break;
  }
  return d.map((x) => DIGITS[x]).join('');
}
