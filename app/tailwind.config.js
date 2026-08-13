/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ["class"],
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        /* ---- shadcn semantic tokens (mapped to design vars) ---- */
        border: "var(--border)",
        input: "var(--border-strong)",
        ring: "var(--brand-500)",
        background: "var(--bg-base)",
        foreground: "var(--ink-900)",
        primary: {
          DEFAULT: "var(--brand-500)",
          foreground: "#FFFFFF",
        },
        secondary: {
          DEFAULT: "var(--bg-subtle)",
          foreground: "var(--ink-900)",
        },
        destructive: {
          DEFAULT: "var(--red)",
          foreground: "#FFFFFF",
        },
        muted: {
          DEFAULT: "var(--bg-subtle)",
          foreground: "var(--ink-500)",
        },
        accent: {
          DEFAULT: "var(--brand-50)",
          foreground: "var(--brand-700)",
        },
        popover: {
          DEFAULT: "var(--surface)",
          foreground: "var(--ink-900)",
        },
        card: {
          DEFAULT: "var(--surface)",
          foreground: "var(--ink-900)",
        },
        /* ---- FishNote 雾蓝 design tokens ---- */
        base: "var(--bg-base)",
        subtle: "var(--bg-subtle)",
        surface: "var(--surface)",
        line: {
          DEFAULT: "var(--border)",
          strong: "var(--border-strong)",
        },
        ink: {
          900: "var(--ink-900)",
          700: "var(--ink-700)",
          500: "var(--ink-500)",
          400: "var(--ink-400)",
          300: "var(--ink-300)",
        },
        brand: {
          50: "var(--brand-50)",
          100: "var(--brand-100)",
          200: "var(--brand-200)",
          300: "var(--brand-300)",
          400: "var(--brand-400)",
          500: "var(--brand-500)",
          600: "var(--brand-600)",
          700: "var(--brand-700)",
        },
        ai: {
          50: "var(--ai-50)",
          100: "var(--ai-100)",
          200: "var(--ai-200)",
          400: "var(--ai-400)",
          500: "var(--ai-500)",
          600: "var(--ai-600)",
          700: "var(--ai-700)",
        },
        heat: {
          0: "var(--heat-0)",
          1: "var(--heat-1)",
          2: "var(--heat-2)",
          3: "var(--heat-3)",
          4: "var(--heat-4)",
        },
        amber: {
          DEFAULT: "var(--amber)",
          soft: "var(--amber-soft)",
        },
        red: {
          DEFAULT: "var(--red)",
          soft: "var(--red-soft)",
        },
        blue: {
          DEFAULT: "var(--blue)",
          soft: "var(--blue-soft)",
        },
        ok: {
          DEFAULT: "var(--ok)",
          soft: "var(--ok-soft)",
        },
      },
      /**
       * 单一圆角标尺（design.md §5）。
       *
       * 原先并存两套：shadcn 的 xs/sm/md/lg/xl（由 --radius 推导）与设计稿的
       * r-sm/r-md/r-lg/r-xl。后者是个陷阱——`rounded-r-md` 会同时命中
       * 自定义键 "r-md" 和 Tailwind 内置的 `rounded-r-{size}`（只圆右侧），
       * 且内置规则在产出 CSS 中排在后面，右侧圆角被覆盖成 shadcn 的值：
       *   rounded-r-md → 左 12px / 右 10px
       *   rounded-r-lg → 左 16px / 右 12px
       *   rounded-r-xl → 左 20px / 右 16px
       * 全站 147 处卡片因此左右不对称。现统一为标准名，值取设计稿刻度。
       */
      borderRadius: {
        xs: "6px",
        sm: "8px",
        md: "12px",
        lg: "16px",
        xl: "20px",
        "2xl": "24px",
      },
      /**
       * 字号标尺。此前全站 591 处一律写 `text-[13px]` 这类任意值、标准标尺零使用，
       * 导致「13 还是 14」全凭手感，改版无从下手。这里把 UI 文本档位固化下来。
       *
       * 刻意只给 font-size、不给 line-height：任意值写法本来就只产出 font-size，
       * 行高由各处的 leading-* 或继承决定；若在此附带 line-height 会改变既有排版。
       *
       * 例外：展示型一次性字号（17 / 22 / 26 / 56px，合计 7 处，用于英雄标题与
       * 大号指标数字）仍写任意值，不入标尺——避免为个位数用例污染刻度。
       */
      fontSize: {
        '2xs': '10px',  // 角标、超小说明
        xs: '11px',     // 快捷键、次级标签
        sm: '12px',     // 辅助文案、表单标签
        // 注意：不能叫 base —— colors 里已有 base(var(--bg-base))，
        // 同名会让 text-base 同时产出 font-size 与 color 两条规则（撞名陷阱）
        body: '13px',   // 界面正文（最常用）
        md: '14px',     // 长文正文（design.md 基准）
        lg: '15px',     // 强调正文 / h4
        xl: '16px',     // 小标题
        '2xl': '18px',  // 区块标题
        '3xl': '20px',  // 页面标题
        '4xl': '24px',  // 大标题
        '5xl': '28px',  // 展示标题
        '6xl': '32px',  // 指标数字
        '7xl': '36px',  // 大号指标数字
      },
      boxShadow: {
        card: "var(--shadow-card)",
        hover: "var(--shadow-hover)",
        pop: "var(--shadow-pop)",
        ai: "var(--shadow-ai)",
        // 按钮专用阴影：深浅色均为纯黑投影，深色下不会出现 shadow-card 的白色外发光
        btn: "var(--shadow-btn)",
        "btn-hover": "var(--shadow-btn-hover)",
      },
      // Sora / JetBrains Mono 由 @fontsource 本地打包（见 main.tsx），中文走系统字体栈
      fontFamily: {
        sans: ['"Noto Sans SC"', 'system-ui', '-apple-system', '"PingFang SC"', '"Microsoft YaHei"', 'sans-serif'],
        display: ['Sora', '"Noto Sans SC"', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      transitionTimingFunction: {
        "out-emphasized": "cubic-bezier(.16,1,.3,1)",
        standard: "cubic-bezier(.4,0,.2,1)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        "caret-blink": {
          "0%,70%,100%": { opacity: "1" },
          "20%,50%": { opacity: "0" },
        },
        "ai-shine": {
          "0%": { backgroundPosition: "200% 0" },
          "100%": { backgroundPosition: "-200% 0" },
        },
        "float-breathe": {
          "0%,100%": { transform: "translateY(-4px)" },
          "50%": { transform: "translateY(4px)" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "caret-blink": "caret-blink 1.25s ease-out infinite",
        "ai-shine": "ai-shine 1.2s linear infinite",
        "float-breathe": "float-breathe 4s ease-in-out infinite",
      },
    },
  },
  plugins: [require("tailwindcss-animate")],
}
