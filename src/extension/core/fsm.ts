/*
 * core/fsm.ts — C-T1b PlayerFSM（U-T1b）。纯迁移表；副作用由播放控制器执行。
 * Idle → Resolving → Buffering → Playing ⇄ Paused → Ended → (next)；Error → Skipping。
 * 单槽（B1）：只有一个媒体元素，「任一时刻只有一个 Deck 出声」天然成立；双 Deck 在 B2。
 */
export const STATES = ['idle', 'resolving', 'buffering', 'playing', 'paused', 'ended', 'error', 'skipping'] as const;
export type PlayerState = (typeof STATES)[number];

export const EVENTS = ['load', 'resolved', 'resolveFail', 'canPlay', 'waiting', 'pause', 'play', 'ended', 'mediaError', 'skip', 'stop'] as const;
export type PlayerEvent = (typeof EVENTS)[number];

/** 迁移表：未登记的 (state, event) 视为非法，状态不变。 */
export const TABLE: Readonly<Record<PlayerState, Partial<Record<PlayerEvent, PlayerState>>>> = {
  idle: { load: 'resolving' },
  resolving: { resolved: 'buffering', resolveFail: 'error', load: 'resolving', skip: 'skipping', stop: 'idle' },
  buffering: { canPlay: 'playing', pause: 'paused', mediaError: 'error', load: 'resolving', skip: 'skipping', stop: 'idle', ended: 'ended' },
  playing: { pause: 'paused', waiting: 'buffering', ended: 'ended', mediaError: 'error', load: 'resolving', skip: 'skipping', stop: 'idle' },
  paused: { play: 'playing', load: 'resolving', skip: 'skipping', stop: 'idle', mediaError: 'error' },
  ended: { load: 'resolving', stop: 'idle' },
  error: { skip: 'skipping', load: 'resolving', stop: 'idle' },
  skipping: { load: 'resolving', stop: 'idle' },
};

export function transition(s: PlayerState, e: PlayerEvent): { state: PlayerState; valid: boolean } {
  const to = TABLE[s][e];
  return to ? { state: to, valid: true } : { state: s, valid: false };
}

/** 是否处于「正在出声或即将出声」——用于 UI 播放/暂停按钮。 */
export const isActive = (s: PlayerState) => s === 'playing' || s === 'buffering' || s === 'resolving';
