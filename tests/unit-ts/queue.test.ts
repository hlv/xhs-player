// U-T1a QueueModel：列表循环；随机操作序列下索引始终有效（属性测试）。
import { describe, expect, it } from 'vitest';
import { NotInB1Error, Queue } from '../../src/extension/core/queue';
import { rng } from './util';

const keys = (n: number) => Array.from({ length: n }, (_, i) => 'k' + i);

describe('Queue 列表循环（B1）', () => {
  it('20 首：next 走完一轮回到 0，prev 在 0 回到末尾', () => {
    const q = new Queue();
    q.load(keys(20));
    const seen = [q.current()];
    for (let i = 0; i < 20; i++) seen.push(q.next());
    expect(seen.slice(0, 20)).toEqual(keys(20));
    expect(seen[20]).toBe('k0');
    expect(q.prev()).toBe('k19');
  });
  it('空队列：next/prev/current 为 null，index = -1', () => {
    const q = new Queue();
    q.load([]);
    expect([q.next(), q.prev(), q.current(), q.index]).toEqual([null, null, null, -1]);
  });
  it('jump 越界拒绝；insertNext 成为下一首', () => {
    const q = new Queue();
    q.load(keys(3), 1);
    expect(q.jump(3)).toBeNull();
    expect(q.jump(-1)).toBeNull();
    q.insertNext('x');
    expect(q.next()).toBe('x');
    expect(q.next()).toBe('k2');
  });
  it('replaceItems：当前项保留 → 跟随；当前项被删 → next 落在原位置的新项', () => {
    const q = new Queue();
    q.load(keys(5), 2);
    q.replaceItems(['k4', 'k2', 'k0']);
    expect(q.current()).toBe('k2');
    q.load(keys(5), 2);
    q.replaceItems(['k0', 'k1', 'k3', 'k4']);
    expect(q.next()).toBe('k3');
    q.load(keys(3), 0);
    q.replaceItems(['k1', 'k2']);
    expect(q.next()).toBe('k1');
  });
  it('setMode：repeat=one / shuffle 留到 B2', () => {
    const q = new Queue();
    expect(() => q.setMode({ repeat: 'one', shuffle: false })).toThrow(NotInB1Error);
    expect(() => q.setMode({ repeat: 'all', shuffle: true })).toThrow(NotInB1Error);
    q.setMode({ repeat: 'all', shuffle: false });
    expect(q.getMode()).toEqual({ repeat: 'all', shuffle: false });
  });
  it('属性：10 000 步随机操作，索引始终有效', () => {
    const r = rng(42);
    const q = new Queue();
    let items = keys(5);
    q.load(items);
    for (let step = 0; step < 10_000; step++) {
      const op = Math.floor(r() * 7);
      if (op === 0) q.next();
      else if (op === 1) q.prev();
      else if (op === 2) q.jump(Math.floor(r() * (items.length + 2)) - 1);
      else if (op === 3) q.insertNext('i' + step);
      else if (op === 4) { items = [...q.list].filter(() => r() > 0.3); q.replaceItems(items); }
      else if (op === 5) { items = [...q.list, 'a' + step]; q.replaceItems(items); }
      else q.load(keys(Math.floor(r() * 6)), Math.floor(r() * 8));
      items = [...q.list];
      if (q.length) {
        expect(q.index).toBeGreaterThanOrEqual(0);
        expect(q.index).toBeLessThan(q.length);
        expect(q.current()).toBe(q.list[q.index]);
      } else {
        expect(q.index).toBe(-1);
      }
    }
  });
});
