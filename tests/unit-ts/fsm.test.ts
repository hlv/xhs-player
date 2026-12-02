// U-T1b PlayerFSM：迁移表全覆盖（8 状态 × 11 事件）。
import { describe, expect, it } from 'vitest';
import { EVENTS, STATES, TABLE, transition, type PlayerEvent, type PlayerState } from '../../src/extension/core/fsm';

describe('PlayerFSM', () => {
  it('全部 (状态, 事件) 对：登记的迁移生效，未登记的保持原状态并标非法', () => {
    let valid = 0;
    for (const s of STATES) for (const e of EVENTS) {
      const r = transition(s, e);
      const to = TABLE[s][e];
      if (to) { expect(r).toEqual({ state: to, valid: true }); valid++; } else expect(r).toEqual({ state: s, valid: false });
    }
    expect(valid).toBeGreaterThan(30);
  });
  it('主路径：Idle → Resolving → Buffering → Playing ⇄ Paused → Ended → (next) Resolving', () => {
    const path: [PlayerEvent, PlayerState][] = [['load', 'resolving'], ['resolved', 'buffering'], ['canPlay', 'playing'], ['pause', 'paused'], ['play', 'playing'], ['waiting', 'buffering'], ['canPlay', 'playing'], ['ended', 'ended'], ['load', 'resolving']];
    let s: PlayerState = 'idle';
    for (const [e, to] of path) { s = transition(s, e).state; expect(s).toBe(to); }
  });
  it('错误路径：Error → Skipping → Resolving；任意非 idle 状态可 stop', () => {
    expect(transition('playing', 'mediaError').state).toBe('error');
    expect(transition('error', 'skip').state).toBe('skipping');
    expect(transition('skipping', 'load').state).toBe('resolving');
    for (const s of STATES) if (s !== 'idle') expect(transition(s, 'stop').state).toBe('idle');
  });
  it('每个状态都可达且都有出边（无死状态）', () => {
    const reach = new Set<PlayerState>(['idle']);
    let grew = true;
    while (grew) { grew = false; for (const s of [...reach]) for (const to of Object.values(TABLE[s])) if (to && !reach.has(to)) { reach.add(to); grew = true; } }
    expect([...reach].sort()).toEqual([...STATES].sort());
    for (const s of STATES) expect(Object.keys(TABLE[s]).length).toBeGreaterThan(0);
  });
});
