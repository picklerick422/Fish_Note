/**
 * mammoth 浏览器打包版类型声明（mammoth 包未为 mammoth.browser.js 提供 .d.ts）。
 * 仅供 ArkWeb/纯前端动态 import('mammoth/mammoth.browser.js') 抽取 docx 文本使用，
 * 走浏览器原生打包版（避免 node 依赖在壳内不可用）。
 */
declare module 'mammoth/mammoth.browser.js' {
  export function extractRawText(input: { arrayBuffer: ArrayBuffer }): Promise<{ value?: string }>
  export function convertToHtml(input: { arrayBuffer: ArrayBuffer }): Promise<{ value?: string }>
}
