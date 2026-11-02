import path from "path"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { inspectAttr } from 'plugin-inspect-react-code'

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  base: './',
  // inspectAttr 仅在 dev server（serve）启用，避免生产构建注入额外 data-* 属性的运行时开销
  plugins: [command === 'serve' && inspectAttr(), react()].filter(Boolean),
  server: {
    port: 3000,
    proxy: {
      // 开发期微信读书官方网关代理（壳内由 ArkWeb 原生桥转发，见 lib/weread.ts）
      '/weread-proxy': {
        target: 'https://i.weread.qq.com',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/weread-proxy/, ''),
      },
      // 开发期微信读书 Skill 包下载代理（官方 CDN 无 CORS 头，浏览器直连会被拦截；壳内走 fishnote://wereadSkill 原生桥）
      '/weread-skill-proxy': {
        target: 'https://cdn.weread.qq.com',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/weread-skill-proxy/, ''),
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    // 生产环境不产出 sourcemap，减小产物体积
    sourcemap: command === 'build' ? false : true,
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom', 'react-router'],
          'vendor-charts': ['recharts'],
          'vendor-markdown': ['react-markdown', 'remark-gfm', 'rehype-highlight', 'highlight.js'],
          'vendor-motion': ['framer-motion'],
        },
      },
    },
  },
}));
