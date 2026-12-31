import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// 仅开发期：放宽渲染层 CSP 的 connect-src 以允许 Vite HMR 的 WebSocket（生产 CSP 不变）。
const devRendererCspPlugin: Plugin = {
  name: 'jsll-dev-renderer-csp',
  apply: 'serve',
  transformIndexHtml(html) {
    return html.replace(
      "connect-src 'self';",
      "connect-src 'self' ws://localhost:* http://localhost:*;",
    );
  },
};

export default defineConfig({
  main: {
    build: {
      externalizeDeps: true,
      outDir: 'out/main',
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          'runtime-log-writer': resolve('src/main/runtime-log-writer.ts'),
        }
      }
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@core': resolve('src/core')
      }
    }
  },
  preload: {
    build: {
      externalizeDeps: true,
      outDir: 'out/preload',
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    root: resolve('src/renderer'),
    build: {
      outDir: 'out/renderer',
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html')
        }
      }
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@renderer': resolve('src/renderer/src')
      },
      // 防止 Milkdown 与内置 ProseMirror 各自打包出双份运行时（3.0-R8-2）
      dedupe: [
        'prosemirror-state',
        'prosemirror-view',
        'prosemirror-model',
        'prosemirror-transform',
        'prosemirror-commands',
        'prosemirror-keymap',
        'prosemirror-history',
        'prosemirror-inputrules',
        'prosemirror-schema-list',
        'prosemirror-dropcursor',
        'prosemirror-gapcursor'
      ]
    },
    plugins: [react(), tailwindcss(), devRendererCspPlugin]
  }
});
