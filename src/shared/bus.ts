/*
 * shared/bus.ts — C-X2a TypedBus（U-X2a：判别联合 + zod 运行时校验）。
 * 传输层注入（chrome.runtime 或测试用内存通道），本文件不依赖 chrome.* 全局。
 * 请求与响应两个方向都校验；校验失败返回 { ok:false, error:'schema:…' }，不抛到对端。
 */
import { z } from 'zod';
import { BreakerState, NoteRef, StreamSet } from './types';

const PlaylistSummary = z.object({ id: z.string(), name: z.string(), count: z.number() });

/** 请求 schema（type → payload）与响应 schema 成对登记。 */
export const BusSpec = {
  /** content → SW：把当前页面已读到的笔记与流写入库（C-I2a）。 */
  'note.ingest': {
    req: z.object({ ref: NoteRef, streams: StreamSet.nullable() }),
    res: z.object({ noteKey: z.string() }),
  },
  'playlists.list': {
    req: z.object({}),
    res: z.object({ playlists: z.array(PlaylistSummary) }),
  },
  'playlist.create': {
    req: z.object({ name: z.string().min(1).max(200) }),
    res: z.object({ id: z.string() }),
  },
  'playlist.addNote': {
    req: z.object({ playlistId: z.string(), noteKey: z.string() }),
    res: z.object({ added: z.boolean() }),
  },
  /** content → SW：页面本身落到验证页（Plan-Complete §5.2 capture.anomaly）。url 不含 query。 */
  'capture.anomaly': {
    req: z.object({ reason: z.enum(['verify-page']), url: z.string() }),
    res: z.object({ breaker: BreakerState }),
  },
  'breaker.get': {
    req: z.object({}),
    res: z.object({ breaker: BreakerState }),
  },
  /** SW → 扩展页：库有变更（外部加入后刷新）。 */
  'library.changed': {
    req: z.object({ noteKey: z.string().optional() }),
    res: z.object({}),
  },
} as const;

export type BusType = keyof typeof BusSpec;
export type BusReq<T extends BusType> = z.infer<(typeof BusSpec)[T]['req']>;
export type BusRes<T extends BusType> = z.infer<(typeof BusSpec)[T]['res']>;
export type Envelope = { [T in BusType]: { type: T; payload: BusReq<T> } }[BusType];
export type Reply<T extends BusType> = { ok: true; data: BusRes<T> } | { ok: false; error: string };

const BUS_TYPES = Object.keys(BusSpec) as BusType[];
export const EnvelopeSchema = z.object({ type: z.enum(BUS_TYPES as [BusType, ...BusType[]]), payload: z.unknown() });

export type Handlers = { [T in BusType]?: (payload: BusReq<T>) => Promise<BusRes<T>> | BusRes<T> };

/** 传输：发送一个信封，返回对端原始回复。 */
export type SendFn = (env: unknown) => Promise<unknown>;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 校验信封并分派到处理器；结果总是 Reply（不抛）。 */
export async function dispatch(handlers: Handlers, raw: unknown): Promise<Reply<BusType> | undefined> {
  const env = EnvelopeSchema.safeParse(raw);
  if (!env.success) return undefined; // 非本总线消息：交给其他监听者
  const type = env.data.type;
  const h = handlers[type] as ((p: unknown) => Promise<unknown> | unknown) | undefined;
  if (!h) return undefined;
  const p = BusSpec[type].req.safeParse(env.data.payload);
  if (!p.success) return { ok: false, error: 'schema:req:' + type };
  try {
    const out = await h(p.data);
    const r = BusSpec[type].res.safeParse(out);
    if (!r.success) return { ok: false, error: 'schema:res:' + type };
    return { ok: true, data: r.data } as Reply<BusType>;
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  }
}

/** 发送端：类型安全的 send；对端回复同样经 zod 校验。 */
export function createSender(send: SendFn) {
  return async function call<T extends BusType>(type: T, payload: BusReq<T>): Promise<BusRes<T>> {
    const req = BusSpec[type].req.safeParse(payload);
    if (!req.success) throw new Error('schema:req:' + type);
    const raw = (await send({ type, payload: req.data })) as Reply<T> | undefined;
    if (!raw || typeof raw !== 'object') throw new Error('no-reply:' + type);
    if (!raw.ok) throw new Error(raw.error);
    const res = BusSpec[type].res.safeParse(raw.data);
    if (!res.success) throw new Error('schema:res:' + type);
    return res.data as BusRes<T>;
  };
}
