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

/** 重置 clone 中 framer-motion 动画元素的中间态。
 * 涟漪圆盘/位图在点击瞬间 clone 整页，若某元素正播入场动画（如侧边栏深浅切换按钮的
 * 图标 rotate/opacity 切换），clone 会冻结该中间态（opacity≈0、transform 未归零），
 * 孔内该元素显示为「透明/错位」= 按钮在涟漪期间消失。圆盘/位图语义是「目标主题的完整
 * 终态页」，故把这类残留动画态重置为完成态。终态值（opacity:1 / transform:none）重置是
 * no-op，不影响已完成元素；仅处理内联 style——设计上永久半透明的元素用 class 定义不受影响。 */
export function resetCloneMotionState(clone: HTMLElement): void {
  for (const el of clone.querySelectorAll<HTMLElement>('[style]')) {
    const s = el.style
    if (s.opacity && s.opacity !== '1') s.opacity = '1'
    if (s.transform && s.transform !== 'none' && s.transform !== '') s.transform = 'none'
  }
}

/** 位图面积上限（px）。控制纹理内存与 SVG 解码耗时（2 张 × 2MP × 4B + GPU 副本） */
const SHOT_CAP = 2_000_000
/** 单张截图超时 ms。超时返回 null，动画走 DOM 圆孔降级路径。
 * 全尺寸 SVG（foreignObject 补 xmlns 后）在 ArkWeb 上解码明显变慢，800ms 过紧会导致
 * 频繁降级、丢失水面水波；放宽到 2000ms，位图晚到也只是从当前进度接续，不卡动画。 */
const SHOT_TIMEOUT = 2000

/** 截图缓存：key = `${dark}|${viewW}|${viewH}`。null 表示确实截图失败过，不再重试（超时不算失败） */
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
    // 1.5 重置 framer-motion 动画中间态（位图是「目标主题完整页」，正在入场的元素显示为终态）
    resetCloneMotionState(bodyClone)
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
    // 5. 主题类 + body 背景内联到根（foreignObject 里无 body 元素，body 选择器不生效）。
    //    底色必须内联 var(--bg-base) 而不是 live 页的计算值：clone 根带 .dark/.theme-light，
    //    变量按目标主题就地解析；若写死 live（旧主题）计算值，「新主题位图」会带着旧底色，
    //    收尾摘层瞬间所有透出页面底色的元素（透明背景组件）闪回旧色一帧
    bodyClone.className = `theme-clone ${dark ? 'dark' : 'theme-light'}`
    let bgCss = `margin:0;width:${viewW + docLeft}px;min-height:${viewH + docTop}px;`
    bgCss += `background-color:var(--bg-base);`
    if (docTop || docLeft) bgCss += `transform:translate(${-docLeft}px,${-docTop}px);`
    bodyClone.style.cssText = bgCss
    // 5.5 位图目标尺寸（面积 cap）：SVG 直接以该分辨率栅格化（viewBox 缩放整页），
    //     解码量从「整窗原始分辨率」降为 ≤SHOT_CAP，ArkWeb 上 decode 更快更稳、少超时
    const { w: rw, h: rh } = shotResolution(viewW, viewH)
    // 6. XML 序列化（body 标签换成 div：div 默认无 margin，body 规则不匹配也无妨）。
    //    关键：foreignObject 内容必须声明 XHTML 命名空间，否则浏览器把 HTML 当 SVG
    //    未知元素渲染，布局尺寸崩坏（整窗缩成一小块挤在角落）。
    const xml = new XMLSerializer()
      .serializeToString(bodyClone)
      .replace('<body', '<div xmlns="http://www.w3.org/1999/xhtml"')
      .replace('</body>', '</div>')
    // 6.5 svg width/height = 输出像素（栅格化尺寸），viewBox 保持整窗坐标、foreignObject 仍按
    //     整窗布局——内容正确且整体缩放，不会重蹈「缩角落」覆辙（那是 xmlns 缺失导致的布局崩坏）
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${rw}" height="${rh}" viewBox="0 0 ${viewW} ${viewH}">` +
      `<foreignObject width="${viewW}" height="${viewH}">${xml}</foreignObject></svg>`
    // 7. 解码
    const img = new Image()
    const loaded = await new Promise<boolean>((res) => {
      img.onload = () => res(true)
      img.onerror = () => res(false)
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    })
    if (!loaded) return null
    // 8. 画入位图 canvas（SVG 已按 rw×rh 栅格化，1:1 拷贝，不再二次缩放）
    const canvas = document.createElement('canvas')
    canvas.width = rw
    canvas.height = rh
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(img, 0, 0, rw, rh, 0, 0, rw, rh)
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
    // 成功结果始终写缓存——超时只是「本次」降级走 DOM 圆盘，不能把 null 写死挡住
    // 晚到的成功位图（否则慢设备上首次超时后整个会话都拿不到水波位图）；
    // 仅确实失败（doShot 返回 null）才缓存 null，避免每次切换都重试白费
    if (c) cache.set(key, c)
    else cache.set(key, null)
    return c
  })
  const raced = await Promise.race([
    p,
    new Promise<null>((res) =>
      setTimeout(() => {
        // 超时：只让本次调用降级，不写缓存（doShot 仍在后台跑，成功后由上面的 then 写缓存）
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

/** 位图目标分辨率（SHOT_CAP 面积上限对应的缩放）。
    供覆盖层在真实位图就绪前创建同尺寸占位 canvas，保证升级真折射时画布无需改尺寸。 */
export function shotResolution(viewW: number, viewH: number): { w: number; h: number } {
  const scale = Math.min(1, Math.sqrt(SHOT_CAP / (viewW * viewH)))
  return { w: Math.max(1, Math.round(viewW * scale)), h: Math.max(1, Math.round(viewH * scale)) }
}
