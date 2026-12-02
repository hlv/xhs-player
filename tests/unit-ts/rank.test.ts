// U-K1b 分数索引：插入不重排全表；键有序、不膨胀。
import { describe, expect, it } from 'vitest';
import { FIRST_RANK, rankAfter, rankBetween } from '../../src/extension/core/rank';
import { rng } from './util';

describe('rank', () => {
  it('rankBetween 严格居中', () => {
    expect(rankBetween('', null) > '').toBe(true);
    const a = 'a1', b = 'a2';
    const m = rankBetween(a, b);
    expect(m > a && m < b).toBe(true);
    expect(() => rankBetween('b', 'a')).toThrow();
    expect(() => rankBetween('a0', null)).toThrow('trailing zero');
  });
  it('rankAfter 定长递增：5 000 次追加（N-12）键长不变且严格递增', () => {
    let k = rankAfter(null);
    expect(k).toBe(FIRST_RANK);
    for (let i = 0; i < 5000; i++) {
      const n = rankAfter(k);
      expect(n > k).toBe(true);
      expect(n.endsWith('0')).toBe(false);
      k = n;
    }
    expect(k.length).toBe(FIRST_RANK.length);
  });
  it('属性：随机位置插入 2 000 次后，按键排序 = 逻辑顺序', () => {
    const r = rng(7);
    const keys: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const at = Math.floor(r() * (keys.length + 1));
      const k = rankBetween(keys[at - 1] ?? '', keys[at] ?? null);
      keys.splice(at, 0, k);
    }
    expect([...keys].sort()).toEqual(keys);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
