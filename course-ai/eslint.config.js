import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";

/**
 * 扁平配置（ESLint 9+）。基线只开 JS/TS 推荐规则 + React Hooks，
 * 不启用 type-checked 全量规则，避免对既有代码产生海量噪音。
 */
export default tseslint.config(
  {
    ignores: [
      "dist",
      "src-tauri/target",
      // 打包用的第三方程序（yt-dlp 目录版里带着 JS 文件）
      "src-tauri/binaries",
      "node_modules",
      "*.config.js",
      "*.config.ts",
      // 第三方的发布包，原样放着。
      "src-tauri/src/code_runner/web/sqlite/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // 截图脚本：入口跑在 Node，mock-ipc 经 addInitScript 跑在页面里。
    files: ["tools/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.browser, ...globals.node },
    },
  },
  {
    // 跑用户代码的隐藏窗口：page.js 在页面里，其余在 Worker 里（`loadPyodide` 由 pyodide.js 挂上）。
    files: ["src-tauri/src/code_runner/web/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: { ...globals.browser, ...globals.worker, loadPyodide: "readonly" },
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.browser, ...globals.node },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": [
        "warn",
        { allowConstantExport: true },
      ],
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // shadcn/ui 组件文件常在同文件导出 variants 等常量，Fast Refresh 提示无意义。
    files: ["src/ui/**/*.{ts,tsx}"],
    rules: {
      "react-refresh/only-export-components": "off",
    },
  },
  {
    // 测试文件放宽 any 等限制。
    files: ["**/*.test.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
