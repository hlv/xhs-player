/*
 * player/avsync.ts — 伴随音轨跟随视频时钟（高音质：静音 EF4 视频 + 独立 AAC 音频）。
 * 视频是主时钟（状态机的 playing / waiting / ended / error 都来自视频元素）；音频只做跟随：
 *  - 偏差 |d| ≤ DEAD：不动，播放速率回到 1；
 *  - DEAD < |d| ≤ HARD：微调音频速率追赶（变速不变调，听感无跳变），比例 GAIN，限幅 ±MAX_NUDGE；
 *  - |d| > HARD：直接把音频定位到视频时间（缓冲卡顿、用户拖动后）。
 * d = 音频时间 − 视频时间（秒），正数表示音频超前。纯函数，不碰 DOM，便于单测。
 */

/** 死区：40 ms 以内人耳基本察觉不到唇音不同步。 */
export const SYNC_DEAD_S = 0.04;
/** 超过 0.8 s 不再追，直接定位。 */
export const SYNC_HARD_S = 0.8;
/** 速率微调比例：偏差 0.1 s → 速率偏移 5%。 */
export const SYNC_GAIN = 0.5;
/** 速率微调上限 ±8%（再大变速处理的音色变化可闻）。 */
export const SYNC_MAX_NUDGE = 0.08;

export type SyncAction = { seek: boolean; rate: number };

export function syncStep(drift: number): SyncAction {
  if (!isFinite(drift)) return { seek: true, rate: 1 };
  const a = Math.abs(drift);
  if (a > SYNC_HARD_S) return { seek: true, rate: 1 };
  if (a <= SYNC_DEAD_S) return { seek: false, rate: 1 };
  const nudge = Math.min(SYNC_MAX_NUDGE, a * SYNC_GAIN);
  return { seek: false, rate: drift > 0 ? 1 - nudge : 1 + nudge };
}
