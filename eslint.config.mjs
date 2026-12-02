// ESLint 平面配置。R-2：对小红书的请求只能通过 X4.acquire()——
// 除 src/extension/net/x4.ts 外，扩展与共享代码禁止直接使用 fetch / XMLHttpRequest / WebSocket / EventSource / sendBeacon。
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const NET_BAN = 'R-2：网络出口只允许 src/extension/net/x4.ts（X4.acquire）';

export default tseslint.config(
  { ignores: ['node_modules/**', '.output/**', '.wxt/**', 'tests/fixtures/**', 'dist/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/extension/**/*.ts', 'src/shared/**/*.ts'],
    rules: {
      'no-restricted-globals': ['error',
        { name: 'fetch', message: NET_BAN },
        { name: 'XMLHttpRequest', message: NET_BAN },
        { name: 'WebSocket', message: NET_BAN },
        { name: 'EventSource', message: NET_BAN },
      ],
      'no-restricted-properties': ['error',
        { object: 'window', property: 'fetch', message: NET_BAN },
        { object: 'globalThis', property: 'fetch', message: NET_BAN },
        { object: 'self', property: 'fetch', message: NET_BAN },
        { object: 'navigator', property: 'sendBeacon', message: NET_BAN },
      ],
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  {
    files: ['src/extension/net/x4.ts'],
    rules: { 'no-restricted-globals': 'off', 'no-restricted-properties': 'off' },
  },
  {
    files: ['tests/**/*.ts', 'scripts/**/*.{ts,mjs}'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
);
