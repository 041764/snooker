import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
  base: './',
  build: mode === 'single'
    ? {
        // 单文件离线 HTML 的中间产物：单入口、单 chunk、不拆 CSS
        outDir: 'dist-single',
        emptyOutDir: true,
        cssCodeSplit: false,
        assetsInlineLimit: 100_000_000,
        modulePreload: false,
        rolldownOptions: {
          output: {
            codeSplitting: false,
            entryFileNames: 'assets/app.js',
            assetFileNames: 'assets/[name][extname]',
          },
        },
      }
    : {
        outDir: 'dist',
        emptyOutDir: true,
      },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
}));
