import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      // 嵌套工作树属于独立执行现场；主候选的 lint 不应检查其中的另一份源码。
      '.worktrees/**',
      'out/**',
      'dist/**',
      'release/**',
      'evidence/**',
      '_scratch/**',
      // 审计子代理分析参考源码时会在仓库根留 _tmp_* 临时脚本；
      // 它们不是产品代码，不参与 lint，也不该提交。
      '_tmp_*',
      'PLAN/**',
      'NOTEBOOK/**',
      'DIARY/**',
      // vendored 生成产物（cel-js 受限 bundle），不做风格 lint
      'src/shared/model-config/vendor/**'
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        WebSocket: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly'
      }
    }
  },
  {
    files: ['**/*.{ts,tsx,mts}'],
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports' }
      ]
    }
  },
  {
    // GenUI 协议层为第三方 MIT 移植（见 src/shared/genui/NOTICE.md），
    // 控制字符正则是其安全校验的一部分，保持移植原样不做风格改写。
    files: ['src/shared/genui/**/*.ts'],
    rules: {
      'no-control-regex': 'off'
    }
  }
);
