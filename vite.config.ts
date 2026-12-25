import { defineConfig } from 'vitest/config';

/* 站点与单文件共用的构建选项：three.js r160 打进主包后约 673 KB（未压缩），
   本身就是单个入口 / 单 chunk 的离线应用，不做代码分割；把告警线设到 800 KB 只压掉
   ">500KB" 的提示，不隐藏真实回归。 */
const CHUNK_WARN_KB = 800;

export default defineConfig(({ mode }) => ({
  base: './',
  build: mode === 'single'
    ? {
        // 单文件离线 HTML 的中间产物：单入口、单 chunk、不拆 CSS
        outDir: 'dist-single',
        emptyOutDir: true,
        chunkSizeWarningLimit: CHUNK_WARN_KB,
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
        chunkSizeWarningLimit: CHUNK_WARN_KB,
      },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
}));
