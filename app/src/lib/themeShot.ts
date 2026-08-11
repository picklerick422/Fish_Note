/**
 * 主题页面位图化：把指定主题下的整页（视口区域）渲染成一张 canvas 位图，
 * 供 WebGL 水波引擎逐像素采样折射（真折射——波纹扭曲组件内容，而非仅背景）。
 *
 * 原理：DOM clone 现渲（类选择器让主题变量与 dark: 变体生效）→ 样式表文本
 * 内联 → XML 序列化 → SVG foreignObject → <img> 解码 → 画入 canvas。SVG 以
 * <img> 加载时处于受限上下文：外部样式/资源一律不加载，所以样式表与图片都
 * 必须内联进 SVG。
 *
 * 截图成本约 200-500ms（桌面），超出 SHOT_TIMEOUT 返回 null，调用方降级为
 * 纯 DOM 圆孔动画。结果按 (主题, 视口尺寸) 缓存：同一会话内重复切换秒开。
 */

/** 涟漪/水波层标记：clone 时剔除，防止把先前动画层克隆进截图 */
export const STRIP_SEL = '[data-theme-ring],[data-theme-disc],[data-theme-freeze],[data-theme-ink]'

/** 位图面积上限（px）。控制纹理内存与 SVG 解码耗时（2 张 × 2MP × 4B + GPU 副本） */
const SHOT_CAP = 2_000_000
/** 单张截图超时 ms。超时返回 null，动画走 DOM 圆孔降级路径 */
const SHOT_TIMEOUT = 800

/** 截图缓存：key = `${dark}|${viewW}|${viewH}`。null 表示截图失败过，不再重试 */
const cache = new Map<string, HTMLCanvasElement | null>()

/** 收集文档全部样式表文本（@import 跳过——相对路径在 SVG 上下文加载不了） */
function collectCSS(): string {
  let css = ''
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) {
        if (rule instanceof CSSImportRule) continue
        css += rule.cssText + '\n'
      }
    } catch {
      /* 跨域样式表读不到 cssRules，跳过 */
    }
  }
  return css
}

/** 滚动同步：clone 未布局写 scrollTop 无效，改用 transform 偏移呈现滚动后的内容 */
function syncScrollTransform(origRoot: Element, cloneRoot: Element): void {
  const walk = (o: Element, c: Element): void => {
    const ocs = o.children
    const ccs = c.children
    let oi = 0
    let ci = 0
    while (oi < ocs.length && ci < ccs.length) {
      const oe = ocs[oi] as HTMLElement
      const ce = ccs[ci] as HTMLElement
      if (oe.matches(STRIP_SEL)) {
        oi++
        continue
      }
      if (oe.scrollTop > 0 || oe.scrollLeft > 0) {
        const base = ce.style.transform ? ce.style.transform + ' ' : ''
        ce.style.transform = `${base}translate(${-oe.scrollLeft}px, ${-oe.scrollTop}px)`
      }
      walk(oe, ce)
      oi++
      ci++
    }
  }
  walk(origRoot, cloneRoot)
}

/** 图片内联：SVG <img> 上下文不加载外部图，转 dataURL；转不了的用同尺寸半透明占位防布局塌陷 */
async function inlineImages(root: HTMLElement): Promise<void> {
  const imgs = Array.from(root.querySelectorAll('img'))
  await Promise.all(
    imgs.map(async (img) => {
      const src = img.getAttribute('src') || ''
      if (src.startsWith('data:')) return
      try {
        const abs = new URL(src, window.location.href).href
        const res = await fetch(abs, { mode: 'cors' })
        if (!res.ok) throw new Error('fetch fail')
        const blob = await res.blob()
        img.setAttribute('src', await blobToDataURL(blob))
      } catch {
        img.removeAttribute('src')
        img.style.background = 'rgba(127,127,127,0.15)'
      }
    }),
  )
}

function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(fr.result as string)
    fr.onerror = () => reject(fr.error)
    fr.readAsDataURL(blob)
  })
}

async function doShot(dark: boolean, viewW: number, viewH: number): Promise<HTMLCanvasElement | null> {
  try {
    // 1. clone 现渲 + 剔除动画层与 iframe
    const bodyClone = document.body.cloneNode(true) as HTMLElement
    bodyClone.querySelectorAll(STRIP_SEL).forEach((el) => el.remove())
    bodyClone.querySelectorAll('iframe').forEach((f) => f.remove())
    // 2. 样式表文本内联（SVG <img> 上下文不加载外部样式）
    const style = document.createElement('style')
    style.textContent = collectCSS()
    bodyClone.insertBefore(style, bodyClone.firstChild)
    // 3. 滚动同步：文档级滚动用根元素偏移 + min-height 补偿，子容器用 transform
    const sc = document.scrollingElement ?? document.documentElement
    const docTop = sc.scrollTop
    const docLeft = sc.scrollLeft
    syncScrollTransform(document.body, bodyClone)
    // 4. 图片内联
    await inlineImages(bodyClone)
    // 5. 主题类 + body 背景内联到根（foreignObject 里无 body 元素，body 选择器不生效）
    bodyClone.className = `theme-clone ${dark ? 'dark' : 'theme-light'}`
    const cs = getComputedStyle(document.body)
    let bgCss = `margin:0;width:${viewW + docLeft}px;min-height:${viewH + docTop}px;`
    bgCss += `background-color:${cs.backgroundColor};`
    if (cs.backgroundImage !== 'none') {
      bgCss += `background-image:${cs.backgroundImage};`
      bgCss += `background-position:${cs.backgroundPosition};`
      bgCss += `background-size:${cs.backgroundSize};`
      bgCss += `background-repeat:${cs.backgroundRepeat};`
    }
    if (docTop || docLeft) bgCss += `transform:translate(${-docLeft}px,${-docTop}px);`
    bodyClone.style.cssText = bgCss
    // 6. XML 序列化（body 标签换成 div：div 默认无 margin，body 规则不匹配也无妨）
    const xml = new XMLSerializer().serializeToString(bodyClone).replace('<body', '<div').replace('</body>', '</div>')
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${viewW}" height="${viewH}" viewBox="0 0 ${viewW} ${viewH}">` +
      `<foreignObject width="${viewW}" height="${viewH}">${xml}</foreignObject></svg>`
    // 7. 解码
    const img = new Image()
    const loaded = await new Promise<boolean>((res) => {
      img.onload = () => res(true)
      img.onerror = () => res(false)
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    })
    if (!loaded) return null
    // 8. 画入位图 canvas（面积 cap：分辨率降低换取纹理内存与绘制耗时）
    const scale = Math.min(1, Math.sqrt(SHOT_CAP / (viewW * viewH)))
    const bw = Math.max(1, Math.round(viewW * scale))
    const bh = Math.max(1, Math.round(viewH * scale))
    const canvas = document.createElement('canvas')
    canvas.width = bw
    canvas.height = bh
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(img, 0, 0, viewW, viewH, 0, 0, bw, bh)
    // 9. taint 检查：外部资源会让 SVG 画布 tainted，纹理上传会抛错，提前判死
    ctx.getImageData(0, 0, 1, 1)
    return canvas
  } catch {
    return null
  }
}

/**
 * 截取指定主题的页面位图（带缓存与超时）。失败/超时返回 null——调用方保持
 * 纯 DOM 圆孔动画（水面缺省），主题切换不中断。
 */
export async function shotTheme(dark: boolean, viewW: number, viewH: number): Promise<HTMLCanvasElement | null> {
  const key = `${dark}|${viewW}|${viewH}`
  if (cache.has(key)) return cache.get(key)!
  const p = doShot(dark, viewW, viewH).then((c) => {
    if (!cache.has(key)) cache.set(key, c)
    return c
  })
  const raced = await Promise.race([
    p,
    new Promise<null>((res) =>
      setTimeout(() => {
        // 超时：缓存失败结果，避免每次都重试白费
        if (!cache.has(key)) cache.set(key, null)
        res(null)
      }, SHOT_TIMEOUT),
    ),
  ])
  return raced
}

/** 清空截图缓存（页面内容大规模变化后可调用） */
export function clearShotCache(): void {
  cache.clear()
}
