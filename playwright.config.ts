import { defineConfig } from '@playwright/test';

// L3：真实 Chromium 加载解包扩展（.output/chrome-mv3）。所有平台域名被 DNS 置空并由本地 route 应答——不出网。
export default defineConfig({
  testDir: 'tests/integration',
  timeout: 180_000,
  workers: 1,
  reporter: [['list']],
});
