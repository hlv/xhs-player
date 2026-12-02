/*
 * core/queue.ts — C-T1a QueueModel（U-T1a）。纯数据结构，不碰 DOM、不碰平台。
 * B1：repeat=all（列表循环）。repeat=one 与 shuffle 的类型已留（QueueMode，PM-1），实现在 B2（WP-4）。
 * 不变量：items 非空时 0 ≤ idx < items.length；为空时 idx = -1。单操作 O(1)（replaceItems 为 O(n)）。
 */
import { DEFAULT_QUEUE_MODE, type QueueMode } from '../../shared/types';

export class NotInB1Error extends Error {
  constructor(what: string) { super(`${what}：B2（WP-4）实现`); }
}

export class Queue<K extends string = string> {
  private items: K[] = [];
  private idx = -1;
  private mode: QueueMode = { ...DEFAULT_QUEUE_MODE };

  load(items: readonly K[], startIdx = 0): void {
    this.items = items.slice();
    this.idx = this.items.length ? Math.min(Math.max(0, startIdx | 0), this.items.length - 1) : -1;
  }

  get length(): number { return this.items.length; }
  get index(): number { return this.idx; }
  get list(): readonly K[] { return this.items; }
  getMode(): QueueMode { return { ...this.mode }; }
  current(): K | null { return this.idx >= 0 ? (this.items[this.idx] ?? null) : null; }

  setMode(m: QueueMode): void {
    if (m.repeat !== 'all') throw new NotInB1Error('单曲循环');
    if (m.shuffle) throw new NotInB1Error('随机');
    this.mode = { ...m };
  }

  /** 列表循环：末尾回到 0。空队列返回 null。 */
  next(): K | null {
    if (!this.items.length) return null;
    this.idx = (this.idx + 1) % this.items.length;
    return this.current();
  }

  /** 列表循环：0 的上一首是末尾。 */
  prev(): K | null {
    if (!this.items.length) return null;
    this.idx = (this.idx - 1 + this.items.length) % this.items.length;
    return this.current();
  }

  jump(i: number): K | null {
    if (!Number.isInteger(i) || i < 0 || i >= this.items.length) return null;
    this.idx = i;
    return this.current();
  }

  /** 插到当前之后（下一首播它）；空队列时成为唯一项并选中。 */
  insertNext(key: K): void {
    if (!this.items.length) { this.items = [key]; this.idx = 0; return; }
    this.items.splice(this.idx + 1, 0, key);
  }

  /**
   * 列表在播放中被编辑：按新顺序替换。当前项仍在 → 指向它；已被删 → 指向原位置的前一项，
   * 使 next() 落在原位置上的新项（「删掉正在播的，下一首是它后面那首」）。
   */
  replaceItems(items: readonly K[]): void {
    const cur = this.current();
    const old = this.idx;
    this.items = items.slice();
    if (!this.items.length) { this.idx = -1; return; }
    const j = cur === null ? -1 : this.items.indexOf(cur);
    if (j >= 0) this.idx = j;
    else this.idx = (Math.min(Math.max(old, 0), this.items.length) - 1 + this.items.length) % this.items.length;
  }
}
