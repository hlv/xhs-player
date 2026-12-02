// 适配层结构性单测：输入是最小片段，只走代码路径，不代表真实平台格式、不计判收（R-4/R-5）。
import { describe, expect, it } from 'vitest';
import { buildNoteUrl, isAllowedNotePageUrl, isPlatformMediaUrl, noteIdFromPath, parseNoteLink, pickNoteJsonFromWindow, selectAudio, selectVideo, stableCoverUrl, streamExpiry, STREAM_MARGIN_MS, STREAM_TTL_MS, toStreamSet } from '../../src/extension/xhs/adapter';
import { classifyNotePage, isLoginPagePath, isVerifyPath, stripQuery } from '../../src/extension/xhs/classify';
import { jsLiteralToJson, parseInitialState } from '../../src/extension/xhs/jsliteral';

const ID = '0123456789abcdef01234567';

describe('链接', () => {
  it('解析分享文案中的笔记链接，取 token 与 source', () => {
    expect(parseNoteLink(`看看这个 https://www.xiaohongshu.com/explore/${ID}?xsec_token=AB%3D&xsec_source=pc_share 复制本条`)).toEqual({ noteId: ID, xsecToken: 'AB=', xsecSource: 'pc_share' });
    expect(parseNoteLink(`https://www.xiaohongshu.com/discovery/item/${ID}`)).toEqual({ noteId: ID });
    expect(parseNoteLink('http://xhslink.com/a/xyz')).toBeNull();
    expect(parseNoteLink('https://evil.example/explore/' + ID)).toBeNull();
    expect(parseNoteLink(`https://www.xiaohongshu.com/user/profile/${ID}`)).toBeNull();
  });
  it('构造 URL 与白名单一致', () => {
    const u = buildNoteUrl(ID, 'T=', 'pc_collect');
    expect(u).toBe(`https://www.xiaohongshu.com/explore/${ID}?xsec_token=T%3D&xsec_source=pc_collect`);
    expect(isAllowedNotePageUrl(u)).toBe(true);
    expect(noteIdFromPath(`/explore/${ID}`)).toBe(ID);
    expect(noteIdFromPath('/explore')).toBeNull();
  });
});

describe('选流与过期', () => {
  const v = (label: string, w: number, h: number, url = 'http://sns-video-bd.xhscdn.com/' + label + w) => ({ url, backups: [], label, format: 'mp4', width: w, height: h });
  it('只取 EF4，短边 ≤ 1080 的最大者；竖屏按短边', () => {
    expect(selectVideo([v('EF5', 1080, 1920), v('EF4', 720, 1280), v('EF4', 1080, 1920), v('EF4', 1440, 2560)])?.width).toBe(1080);
    expect(selectVideo([v('EF5', 720, 1280)])).toBeNull();
    expect(selectVideo([v('EF4', 1440, 2560), v('EF4', 2160, 3840)])?.width).toBe(1440);
  });
  it('音频：default_stream 优先，其次码率高', () => {
    expect(selectAudio([{ url: 'a', backups: [], bitrate: 100, isDefault: false }, { url: 'b', backups: [], bitrate: 200, isDefault: true }])?.url).toBe('b');
    expect(selectAudio([{ url: 'a', backups: [], bitrate: 190, isDefault: false }, { url: 'b', backups: [], bitrate: 97, isDefault: false }])?.url).toBe('a');
    // 实测：同篇 3 档全标 default → 取最高码率
    expect(selectAudio([97, 194, 130].map((b) => ({ url: 'u' + b, backups: [], bitrate: b, isDefault: true })))?.url).toBe('u194');
  });
  it('t 为十六进制秒；超出 2020–2100 无效', () => {
    expect(streamExpiry('https://x/v.mp4?sign=s&t=6a5f1c00')).toBe(0x6a5f1c00 * 1000);
    expect(streamExpiry('https://x/v.mp4?t=00000001')).toBeNull();
    expect(streamExpiry('https://x/v.mp4')).toBeNull();
  });
  it('toStreamSet：https 改写、媒体白名单、过期 = min(t) − 10 min；无 t → now + 84 h − 10 min', () => {
    const t = 0x6a5f1c00;
    const note = { video: { media: { stream: { EF4: [{ masterUrl: `http://sns-video-bd.xhscdn.com/a.mp4?t=${t.toString(16)}`, backupUrls: ['http://evil.example/x.mp4', 'http://sns-bak.xhscdn.com/a.mp4'], format: 'mp4', width: 720, height: 1280 }] } },
      mediaV2: JSON.stringify({ audio_stream: { AAC: [{ master_url: 'http://sns-video-bd.xhscdn.com/a.m4a', backup_urls: [], audio_bitrate: 97 }] } }) } };
    const s = toStreamSet(note, 5);
    expect(s?.streams.map((x) => [x.media, x.codec, x.url.slice(0, 8)])).toEqual([['video', 'h264', 'https://'], ['audio', 'aac', 'https://']]);
    expect(s?.streams[0]?.fallbackUrls).toEqual(['https://sns-bak.xhscdn.com/a.mp4']);
    expect(s?.expiresAt).toBe(t * 1000 - STREAM_MARGIN_MS);
    const s2 = toStreamSet({ video: { media: { stream: { EF4: [{ masterUrl: 'https://sns-video-bd.xhscdn.com/a.mp4' }] } } } }, 5);
    expect(s2?.expiresAt).toBe(5 + STREAM_TTL_MS - STREAM_MARGIN_MS);
    expect(toStreamSet({ video: { media: { stream: { EF4: [{ masterUrl: 'https://evil.example/a.mp4' }] } } } }, 5)).toBeNull();
    expect(toStreamSet({ type: 'normal', imageList: [] }, 5)).toBeNull();
    expect(isPlatformMediaUrl('https://xhscdn.com.evil.example/a')).toBe(false);
  });
});

describe('页面 state', () => {
  it('jsLiteralToJson 处理 undefined 与 new Map', () => {
    expect(JSON.parse(jsLiteralToJson('{"a":undefined,"m":new Map([["k",1]])}'))).toEqual({ a: null, m: [['k', 1]] });
  });
  it('parseInitialState', () => {
    expect(parseInitialState('<script>window.__INITIAL_STATE__={"x":1};</script>')).toEqual({ ok: true, state: { x: 1 } });
    expect(parseInitialState('<html></html>')).toEqual({ ok: false, error: 'no-state' });
  });
  it('pickNoteJsonFromWindow：只取 noteDetailMap 中当前笔记', () => {
    const win = { __INITIAL_STATE__: { note: { noteDetailMap: { [ID]: { note: { noteId: ID, title: 't', type: 'video' } } } } } };
    expect(JSON.parse(pickNoteJsonFromWindow(win, ID) as string)).toEqual({ noteId: ID, title: 't', type: 'video' });
    expect(pickNoteJsonFromWindow(win, 'other')).toBeNull();
    expect(pickNoteJsonFromWindow({}, ID)).toBeNull();
  });
});

describe('判别', () => {
  it('验证页 / 登录页 / 已删除 / 布局', () => {
    expect(classifyNotePage({ status: 200, finalUrl: 'https://www.xiaohongshu.com/website-login/captcha?x', redirected: true })).toBe('verify');
    expect(classifyNotePage({ status: 200, finalUrl: 'https://www.xiaohongshu.com/website-login/login', redirected: true })).toBe('login');
    expect(classifyNotePage({ status: 200, finalUrl: `https://www.xiaohongshu.com/explore/${ID}`, html: '<p>笔记不存在</p>' })).toBe('gone');
    expect(classifyNotePage({ status: 200, finalUrl: `https://www.xiaohongshu.com/explore/${ID}`, html: '<p>x</p>' })).toBe('layout');
    expect(isVerifyPath('/website-login/captcha')).toBe(true);
    expect(isLoginPagePath('/website-login/login')).toBe(true);
    expect(isLoginPagePath('/website-login/captcha')).toBe(false);
    expect(stripQuery('https://a.b/c?xsec_token=s#f')).toBe('https://a.b/c');
  });
});

describe('stableCoverUrl', () => {
  const FID = '1040g00000000000000000000000000000000000';
  it('签名地址 → 无签名 fileId 地址（去样式后缀、https）', () => {
    expect(stableCoverUrl(`http://sns-webpic-qc.xhscdn.com/202611271546/00000000000000000000000000000000/${FID}!nd_dft_wlteh_jpg_3`)).toBe(`https://sns-img-qc.xhscdn.com/${FID}`);
    expect(stableCoverUrl(`http://sns-webpic-qc.xhscdn.com/202611271546/00000000000000000000000000000000/spectrum/${FID}!nd_dft_wlteh_jpg_3`)).toBe(`https://sns-img-qc.xhscdn.com/spectrum/${FID}`);
  });
  it('有 fileId 直接用；已稳定的不变；非平台地址原样', () => {
    expect(stableCoverUrl('http://x.xhscdn.com/whatever', FID)).toBe(`https://sns-img-qc.xhscdn.com/${FID}`);
    expect(stableCoverUrl(`https://sns-img-qc.xhscdn.com/${FID}`)).toBe(`https://sns-img-qc.xhscdn.com/${FID}`);
    expect(stableCoverUrl('data:image/png;base64,AA')).toBe('data:image/png;base64,AA');
    expect(stableCoverUrl('https://example.com/a.jpg')).toBe('https://example.com/a.jpg');
  });
});
