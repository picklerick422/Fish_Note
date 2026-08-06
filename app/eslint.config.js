import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist', 'node_modules.bak']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    // 针对性放宽（理由见逐条注释），避免误报噪音淹没真实问题
    rules: {
      // shadcn/ui 与共享组件常导出样式变体/常量；Fast Refresh 非本项目刚需
      'react-refresh/only-export-components': 'off',
      // React Compiler 未在构建启用；以下为 react-hooks v6 编译器系诊断，非构建期生效：
      // - set-state-in-effect：多为「prop 变化重置旧状态」等官方认可的惯用写法
      // - preserve-manual-memoization：未启用编译器时无意义
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/preserve-manual-memoization': 'off',
    },
  },
])
