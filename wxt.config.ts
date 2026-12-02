import { defineConfig } from 'wxt';

// B1：只出 Chromium MV3 目标（Plan-Complete §1）。
export default defineConfig({
  srcDir: 'src/extension',
  outDir: '.output',
  publicDir: 'src/extension/public',
  browser: 'chrome',
  manifestVersion: 3,
  manifest: {
    name: 'XHS Player',
    description: '小红书收藏播放器（B1：手工列表 + 单槽播放）。只读；对 xiaohongshu.com 的写请求由 DNR 拦截。',
    minimum_chrome_version: '111',
    permissions: ['storage', 'unlimitedStorage', 'declarativeNetRequest', 'declarativeNetRequestFeedback'],
    host_permissions: ['https://*.xiaohongshu.com/*', 'https://*.xhscdn.com/*'],
    action: { default_title: '打开播放器' },
    declarative_net_request: {
      rule_resources: [{ id: 'ro_block', enabled: true, path: 'rules/ro_block.json' }],
    },
  },
});
