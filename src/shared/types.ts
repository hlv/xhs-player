/*
 * shared/types.ts — 共享契约（MC-1 NoteRef、MC-2 PlaySource 等；Plan-Complete §5.1）。
 * 平台无关：本文件不得出现任何平台 URL、JSON 路径或选择器（R-1，tests/unit-ts/r1-kernel-clean.test.ts 强制）。
 */
import { z } from 'zod';

export const Platform = z.literal('xhs');
export type Platform = z.infer<typeof Platform>;

export const NoteKind = z.enum(['video', 'image', 'unknown']);
export type NoteKind = z.infer<typeof NoteKind>;

/** MC-1。ctxToken 属会话凭据：只进本机 IDB，不进日志、不进导出（§5.3）。 */
export const NoteRef = z.object({
  platform: Platform,
  noteId: z.string().min(1),
  ctxToken: z.string().optional(),
  ctxSource: z.string().optional(),
  kind: NoteKind,
  title: z.string(),
  author: z.object({ id: z.string(), name: z.string() }),
  cover: z.string().optional(),
  durationMs: z.number().optional(),
  capturedAt: z.number(),
  sourceCtx: z.enum(['manual', 'link', 'collect']),
});
export type NoteRef = z.infer<typeof NoteRef>;

/** 单条媒体流。codec 为平台原样标签映射后的值；B1 只播 h264（视频）与 aac（仅音频）。 */
export const Stream = z.object({
  url: z.string().url(),
  fallbackUrls: z.array(z.string().url()).default([]),
  codec: z.enum(['h264', 'hevc', 'aac', 'other']),
  media: z.enum(['video', 'audio']),
  width: z.number().optional(),
  height: z.number().optional(),
  bitrate: z.number().optional(),
  durationMs: z.number().optional(),
});
export type Stream = z.infer<typeof Stream>;

/** MC-2 StreamSet。expiresAt 已扣除缓存余量（N-08：到期前 10 min 视为过期）。 */
export const StreamSet = z.object({
  streams: z.array(Stream),
  resolvedAt: z.number(),
  expiresAt: z.number(),
});
export type StreamSet = z.infer<typeof StreamSet>;

export const PlaySource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('stream'), set: StreamSet }),
  z.object({ kind: z.literal('blob'), blobKey: z.string(), mime: z.string(), bytes: z.number() }),
]);
export type PlaySource = z.infer<typeof PlaySource>;

export const ResolveError = z.enum(['expired', 'forbidden', 'decode', 'network', 'gone', 'layout', 'blocked']);
export type ResolveError = z.infer<typeof ResolveError>;

/** PM-1。B1 只实现 repeat=all、shuffle=false；one/shuffle 在 B2（WP-4）。 */
export const QueueMode = z.object({ repeat: z.enum(['all', 'one']), shuffle: z.boolean() });
export type QueueMode = z.infer<typeof QueueMode>;
export const DEFAULT_QUEUE_MODE: QueueMode = { repeat: 'all', shuffle: false };

/** C-K1c：去重键 = platform + ":" + noteId（U-K1c）。 */
export type NoteKey = `${Platform}:${string}`;
export function noteKey(platform: Platform, noteId: string): NoteKey {
  return `${platform}:${noteId}`;
}
export function parseNoteKey(key: string): { platform: Platform; noteId: string } | null {
  const i = key.indexOf(':');
  if (i <= 0) return null;
  const p = Platform.safeParse(key.slice(0, i));
  const id = key.slice(i + 1);
  return p.success && id ? { platform: p.data, noteId: id } : null;
}

/** 熔断状态（N-58：冷却 4 h；两步解除：冷却满 + Expert 确认）。 */
export const BreakerState = z.object({
  open: z.boolean(),
  at: z.number().optional(),
  until: z.number().optional(),
  reason: z.string().optional(),
});
export type BreakerState = z.infer<typeof BreakerState>;
