import js from '@eslint/js';
import globals from 'globals';

/**
 * Batch 0 基线：先把问题**报告出来**，不要求历史代码立刻清零。
 *
 * - `npm run lint`：warnings 不阻断，先把存量问题摊开；
 * - `npm run lint:strict`：`--max-warnings 0`，等存量清完后再接 CI；
 * - 复杂度和文件长度用 warn：它们是治理目标，不是当下的语法错误。
 */
export default [
  {
    ignores: ['node_modules/**', 'e2e/shots/**', 'docs/**', 'zz/**', 'zz2/**', 'zz-etest/**', '**/*.min.js'],
  },
  js.configs.recommended,
  {
    files: ['public/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
  },
  {
    files: [
      'src/**/*.js',
      'bin/**/*.js',
      'scripts/**/*.mjs',
      'desktop/**/*.js',
      'test/**/*.js',
      'e2e/**/*.mjs',
      'eslint.config.js',
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },
  {
    // e2e 的 page.evaluate 回调跑在浏览器里，window / document 是合法的。
    files: ['e2e/**/*.mjs', 'test/**/*.js'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
  {
    rules: {
      // 存量基线：先把问题报出来，Batch 0 不阻断开发。
      'no-undef': 'warn',
      'no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none',
          ignoreRestSiblings: true,
        },
      ],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-constant-condition': ['warn', { checkLoops: false }],
      'no-useless-escape': 'warn',
      'no-case-declarations': 'warn',
      'no-async-promise-executor': 'warn',
      // 终端输出清洗本来就要匹配 \x00-\x1f，这是有意为之。
      'no-control-regex': 'off',

      // 结构治理目标：超大文件/函数先以 warn 暴露，后续批次逐步下降。
      complexity: ['warn', 25],
      'max-lines-per-function': [
        'warn',
        {
          max: 200,
          skipBlankLines: true,
          skipComments: true,
        },
      ],
      'max-lines': [
        'warn',
        {
          max: 800,
          skipBlankLines: true,
          skipComments: true,
        },
      ],
    },
  },
];
