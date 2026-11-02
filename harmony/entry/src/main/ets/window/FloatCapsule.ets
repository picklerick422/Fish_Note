/**
 * 鱼记自动记忆 · 两态悬浮窗（窗口层）
 *
 * 职责边界（只做窗口生命周期与几何，不做业务状态）：
 * - 创建/显示/隐藏/销毁 TYPE_FLOAT 全局悬浮窗（仅 PC / 2in1 支持全局悬浮窗）；
 * - **窗口比内容大一圈（PAD）**：光晕/阴影需要落在窗口内才能被渲染，窗口本身不能恰好等于内容；
 * - **以内容中心为锚**：展开/收起只改尺寸，中心不变（越界时夹回屏内，收起时回到用户锚点）；
 * - **展开/收起动效分两步**：展开先放大窗口再让页面动画；收起先让页面动画再延时缩窗口
 *   （窗口 resize 没有动画，这是平台限制，动效只能由页面内容完成）；
 * - **拖动自己实现**（moveWindowTo 跟随手指）：startMoving() 必须在 Down 同步调用，
 *   会与「轻点展开」冲突（真实事故：想拖动却触发展开）。改用自定义拖动后，
 *   页面可以用「位移阈值 + Up 时才判定轻点」稳定区分拖动与点击；
 * - ⚠ 显示时必须获焦（focusOnShow:true，默认值）：官方《窗口焦点》规定失焦窗口
 *   「WINDOW_INACTIVE：窗口失焦，无法接收输入（点击/按键）」。曾为「不抢焦点」改成
 *   focusOnShow:false，结果悬浮窗看得见但点不动、拖不动（输入事件到不了页面）。
 *   代价：切后台首次弹出时会短暂抢一次焦点（换来可交互，这是平台约束下的取舍）；
 * - 业务状态由 MemoryEngine 写 AppStorage 'fishCapsuleSnapshot'，本层只转发/保存。
 *
 * 单位陷阱（务必区分）：
 * - resize / moveWindowTo / WindowRect：px；ArkUI 布局：vp；
 * - setWindowCornerRadius：vp（不要再乘 density）。
 *
 * 注意：TYPE_FLOAT 全局悬浮窗需要受限权限 ohos.permission.SYSTEM_FLOAT_WINDOW（ACL），
 * 上架审核可能不通过（module.json5 已注明仅调试），失败时只记录错误并返回 false，不抛异常。
 */
import { window, display } from '@kit.ArkUI'
import { preferences } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'
import { BusinessError } from '@kit.BasicServicesKit'
import { hilog } from '@kit.PerformanceAnalysisKit'

const DOMAIN: number = 0x0000
const TAG: string = 'FishNoteCapsule'

/** 悬浮窗页面路由（main_pages.json 已登记） */
const CAPSULE_PAGE: string = 'pages/FloatCapsule'
/** 悬浮窗窗口名（进程内唯一） */
const CAPSULE_WINDOW_NAME: string = 'fishnote-capsule'

/** 内容尺寸（vp）：收起 200×44 / 展开 300×176，与 pages/FloatCapsule 保持一致 */
const CONTENT_W_VP: number = 200
const CONTENT_H_VP: number = 44
const CONTENT_EXPANDED_W_VP: number = 300
const CONTENT_EXPANDED_H_VP: number = 176
/** 窗口四周留给光晕/阴影的留白（vp）：窗口尺寸 = 内容 + 2×PAD */
const GLOW_PAD_VP: number = 20
/** 圆角（vp，直接传 setWindowCornerRadius） */
const CAPSULE_RADIUS_VP: number = 24
/** 距屏幕边缘的默认留白（vp） */
const CAPSULE_MARGIN_VP: number = 8
/** 取屏幕密度失败时的兜底值 */
const FALLBACK_DENSITY: number = 2
/** 展开/收起时页面动画时长（ms），窗口缩尺寸要在这之后 */
export const CAPSULE_EXPAND_ANIM_MS: number = 300
/**
 * 展开/收起时内容需要「补偿」的位移（vp）：收起中心 - 展开中心。
 * 为什么需要它：窗口尺寸/位置只能瞬变（平台没有窗口动画），而展开/收起靠页面动画完成。
 * 贴边时展开态会被夹回屏内 ⇒ 两个状态的内容中心差出一段 S；若不补偿，收起动画播完后
 * 胶囊停在「展开态窗口的中心」，窗口一缩就闪回锚点位置（真机现象：先移动、再闪现）。
 * 页面在动画期间把内容按 S→0（展开）/ 0→S（收起）平移，窗口落位后再清零，视觉上连续。
 */
export const CAPSULE_SHIFT_X_KEY: string = 'fishCapsuleShiftXvP'
export const CAPSULE_SHIFT_Y_KEY: string = 'fishCapsuleShiftYvP'
/** 几何应用完成计数：页面收到后把补偿位移清零（此时窗口已落位，清零不可见） */
export const CAPSULE_GEOMETRY_TICK_KEY: string = 'fishCapsuleGeometryTick'

/** 状态快照（由 MemoryEngine 序列化后写入 AppStorage，本层只转发） */
export const CAPSULE_SNAPSHOT_KEY: string = 'fishCapsuleSnapshot'
/** 展开态（AppStorage 布尔，页面监听后切换布局） */
export const CAPSULE_EXPANDED_KEY: string = 'fishCapsuleExpanded'
/** 旧链路状态文本（兼容 Index 旧采集链路） */
export const CAPSULE_STATUS_KEY: string = 'fishCapsuleStatus'
/** 悬浮窗操作 deep link（Index 监听后转发给 Web：打开今日记忆/暂停/确认） */
export const CAPSULE_DEEPLINK_KEY: string = 'fishMemoryDeepLink'

/** 位置持久化（preferences，单位 px；存的是内容中心，尺寸变化时不会漂移） */
const PREF_NAME: string = 'fishnote-capsule'
const PREF_CENTER_X: string = 'capsuleCenterX'
const PREF_CENTER_Y: string = 'capsuleCenterY'
/** 旧版本存的是左上角（收起态 200×44 窗口），首次升级时换算成中心 */
const PREF_LEGACY_X: string = 'capsuleX'
const PREF_LEGACY_Y: string = 'capsuleY'

let capsuleWindow: window.Window | undefined = undefined
let capsuleWindowId: number = -1
let capsuleCreated: boolean = false
let capsuleVisible: boolean = false
let capsuleExpanded: boolean = false
let capsuleErr: string = ''
let capsuleRectText: string = ''
/** 输入链路诊断：最近一次读到的焦点状态（isFocused）与窗口事件 */
let capsuleFocused: boolean = false
let capsuleWindowEvent: string = ''
/** 窗口左上角（px） */
let capsuleX: number = -1
let capsuleY: number = -1
/**
 * 用户锚点：内容中心（px）。展开态越界夹回屏内时 anchor 不变，
 * 收起后回到锚点，避免反复展开/收起把胶囊越推越偏。
 */
let anchorCenterX: number = -1
let anchorCenterY: number = -1
/** 收起时延时缩窗口的定时器 */
let collapseTimer: number = -1
/** 创建窗口时拿到的上下文，用于 preferences 读写 */
let capsuleCtx: common.Context | undefined = undefined

interface ScreenSizePx {
  width: number
  height: number
}

interface CapsulePosPx {
  x: number
  y: number
}

interface SizePx {
  width: number
  height: number
}

function logInfo(msg: string): void {
  hilog.info(DOMAIN, TAG, '%{public}s', msg)
}

function logWarn(msg: string): void {
  hilog.warn(DOMAIN, TAG, '%{public}s', msg)
}

function errText(e: Object): string {
  const err = e as BusinessError
  return (err.code ?? -1).toString() + ':' + (err.message ?? String(e))
}

/** vp → px（resize/moveWindowTo 用 px） */
function vpToPx(vp: number): number {
  try {
    const d: display.Display = display.getDefaultDisplaySync()
    const density: number = d.densityPixels
    if (density > 0) {
      return Math.round(vp * density)
    }
  } catch (e) {
    logWarn('vpToPx failed: ' + errText(e))
  }
  return Math.round(vp * FALLBACK_DENSITY)
}

/** px → vp（页面 translate 用 vp） */
function pxToVp(px: number): number {
  try {
    const d: display.Display = display.getDefaultDisplaySync()
    if (d.densityPixels > 0) {
      return px / d.densityPixels
    }
  } catch (e) {
    logWarn('pxToVp failed: ' + errText(e))
  }
  return px / FALLBACK_DENSITY
}

/** 屏幕尺寸（px）；异常时给保守兜底值 */
function screenSizePx(): ScreenSizePx {
  try {
    const d: display.Display = display.getDefaultDisplaySync()
    if (d.width > 0 && d.height > 0) {
      return { width: d.width, height: d.height }
    }
  } catch (e) {
    logWarn('screenSizePx failed: ' + errText(e))
  }
  return { width: 1280, height: 800 }
}

/** 窗口尺寸（px）：窗口 = 内容 + 2×PAD */
function windowSizePx(expanded: boolean): SizePx {
  const wVp: number = expanded ? CONTENT_EXPANDED_W_VP : CONTENT_W_VP
  const hVp: number = expanded ? CONTENT_EXPANDED_H_VP : CONTENT_H_VP
  const out: SizePx = {
    width: vpToPx(wVp + GLOW_PAD_VP * 2),
    height: vpToPx(hVp + GLOW_PAD_VP * 2)
  }
  return out
}

/** 把窗口左上角夹回屏幕内 */
function clampPos(x: number, y: number, wPx: number, hPx: number): CapsulePosPx {
  const scr: ScreenSizePx = screenSizePx()
  const margin: number = vpToPx(CAPSULE_MARGIN_VP)
  let nx: number = x
  let ny: number = y
  if (nx + wPx > scr.width - margin) {
    nx = scr.width - wPx - margin
  }
  if (nx < margin) {
    nx = margin
  }
  if (ny + hPx > scr.height - margin) {
    ny = scr.height - hPx - margin
  }
  if (ny < margin) {
    ny = margin
  }
  const out: CapsulePosPx = { x: nx, y: ny }
  return out
}

/** 默认锚点：右下角（px，内容中心） */
function defaultAnchorCenter(): CapsulePosPx {
  const scr: ScreenSizePx = screenSizePx()
  const out: CapsulePosPx = {
    x: scr.width - vpToPx(CONTENT_W_VP / 2 + CAPSULE_MARGIN_VP),
    y: scr.height - vpToPx(CONTENT_H_VP / 2 + CAPSULE_MARGIN_VP)
  }
  return out
}

/** 记录窗口实际位置/尺寸（px） */
function rememberCapsuleRect(win: window.Window): void {
  try {
    const props: window.WindowProperties = win.getWindowProperties()
    const rect: window.Rect = props.windowRect
    if (rect.width > 0 && rect.height > 0) {
      capsuleX = rect.left
      capsuleY = rect.top
      capsuleRectText = rect.width.toString() + 'x' + rect.height.toString() +
        '@' + rect.left.toString() + ',' + rect.top.toString() +
        (capsuleExpanded ? ' expanded' : ' collapsed')
      capsuleWindowId = props.id
    }
  } catch (e) {
    logWarn('rememberCapsuleRect failed: ' + errText(e))
  }
}

/** 从 preferences 读取锚点（px）；兼容旧版「左上角」写法的换算 */
function loadPosition(ctx: common.Context): void {
  try {
    const opt: preferences.Options = { name: PREF_NAME }
    const store: preferences.Preferences = preferences.getPreferencesSync(ctx, opt)
    const cxv: preferences.ValueType = store.getSync(PREF_CENTER_X, -1)
    const cyv: preferences.ValueType = store.getSync(PREF_CENTER_Y, -1)
    if (typeof cxv === 'number' && typeof cyv === 'number' && (cxv as number) >= 0 && (cyv as number) >= 0) {
      anchorCenterX = cxv as number
      anchorCenterY = cyv as number
      return
    }
    const lx: preferences.ValueType = store.getSync(PREF_LEGACY_X, -1)
    const ly: preferences.ValueType = store.getSync(PREF_LEGACY_Y, -1)
    if (typeof lx === 'number' && typeof ly === 'number' && (lx as number) >= 0 && (ly as number) >= 0) {
      // 旧值是收起态窗口左上角（无 PAD）：中心 = 左上 + 内容一半
      anchorCenterX = (lx as number) + vpToPx(CONTENT_W_VP / 2)
      anchorCenterY = (ly as number) + vpToPx(CONTENT_H_VP / 2)
    }
  } catch (e) {
    logWarn('loadPosition failed: ' + errText(e))
  }
}

/** 位置写回 preferences（拖动结束/展开收起/隐藏时调用） */
function persistPosition(): void {
  const ctx: common.Context | undefined = capsuleCtx
  if (ctx === undefined || anchorCenterX < 0 || anchorCenterY < 0) {
    return
  }
  try {
    const opt: preferences.Options = { name: PREF_NAME }
    const store: preferences.Preferences = preferences.getPreferencesSync(ctx, opt)
    store.putSync(PREF_CENTER_X, anchorCenterX)
    store.putSync(PREF_CENTER_Y, anchorCenterY)
    store.flush()
  } catch (e) {
    logWarn('persistPosition failed: ' + errText(e))
  }
}

/** 兼容旧链路：写状态文本 */
export function updateCapsuleStatus(text: string): void {
  AppStorage.setOrCreate<string>(CAPSULE_STATUS_KEY, text)
}

/** 新链路：写整份状态快照 JSON（MemoryEngine 每 400ms 最多写一次） */
export function updateCapsuleSnapshot(json: string): void {
  AppStorage.setOrCreate<string>(CAPSULE_SNAPSHOT_KEY, json)
}

/** 悬浮窗操作 deep link：写 AppStorage，由 Index 监听后转给 Web 处理路由 */
export function sendCapsuleDeepLink(url: string): void {
  AppStorage.setOrCreate<string>(CAPSULE_DEEPLINK_KEY, url)
}

export function isCapsuleCreated(): boolean {
  return capsuleCreated
}

export function isCapsuleShowing(): boolean {
  return capsuleCreated && capsuleVisible
}

export function isCapsuleExpanded(): boolean {
  return capsuleExpanded
}

export function getCapsuleError(): string {
  return capsuleErr
}

export function getCapsuleWindowId(): number {
  return capsuleWindowId
}

export function getCapsuleRectText(): string {
  // 末尾追加输入链路现场：f=是否获焦 e=最近窗口事件 t=页面触摸次数。
  // 「点不动」时先看这一行：t 不涨＝事件没到页面（窗口没焦点/事件没分发）；t 涨但仍无反应＝页面命中链问题。
  const tick: number | undefined = AppStorage.get<number>('fishCapsuleTouchTick')
  const tickText: string = tick === undefined ? '0' : tick.toString()
  const eventText: string = capsuleWindowEvent === '' ? '' : ' e=' + capsuleWindowEvent
  return capsuleRectText + ' f=' + (capsuleFocused ? '1' : '0') + eventText + ' t=' + tickText
}

/** 保证锚点已初始化（读不到持久化位置时退回默认右下角） */
function ensureAnchor(): void {
  if (anchorCenterX < 0 || anchorCenterY < 0) {
    const def: CapsulePosPx = defaultAnchorCenter()
    anchorCenterX = def.x
    anchorCenterY = def.y
  }
}

/** 某状态下窗口左上角（px）：锚点=内容中心，越界时夹回屏内（夹回不修改锚点） */
function capsulePosFor(expanded: boolean): CapsulePosPx {
  ensureAnchor()
  const size: SizePx = windowSizePx(expanded)
  return clampPos(anchorCenterX - size.width / 2, anchorCenterY - size.height / 2, size.width, size.height)
}

/**
 * 计算并下发「内容补偿位移」（vp）：收起中心 - 展开中心。
 * 非贴边时为 0（两个状态同心，无需补偿）；贴边时展开态被夹回屏内，这段差值就是
 * 「收起动画播完后胶囊停在展开窗中心、窗口一缩再闪回锚点」的那段跳变。
 */
function publishAnimShift(): void {
  const collapsedPos: CapsulePosPx = capsulePosFor(false)
  const expandedPos: CapsulePosPx = capsulePosFor(true)
  const collapsedSize: SizePx = windowSizePx(false)
  const expandedSize: SizePx = windowSizePx(true)
  const shiftX: number = (collapsedPos.x + collapsedSize.width / 2) - (expandedPos.x + expandedSize.width / 2)
  const shiftY: number = (collapsedPos.y + collapsedSize.height / 2) - (expandedPos.y + expandedSize.height / 2)
  AppStorage.setOrCreate<number>(CAPSULE_SHIFT_X_KEY, pxToVp(shiftX))
  AppStorage.setOrCreate<number>(CAPSULE_SHIFT_Y_KEY, pxToVp(shiftY))
  logInfo('capsule shift ' + shiftX.toString() + ',' + shiftY.toString())
}

/**
 * 按目标状态调整窗口尺寸与位置。
 * - 尺寸 = 内容 + 2×PAD；
 * - 位置以锚点（内容中心）为准，越界时夹回屏内；夹回不修改锚点本身。
 */
async function applyCapsuleGeometry(expanded: boolean): Promise<boolean> {
  const win: window.Window | undefined = capsuleWindow
  if (win === undefined) {
    return false
  }
  const size: SizePx = windowSizePx(expanded)
  try {
    publishAnimShift()
    const pos: CapsulePosPx = capsulePosFor(expanded)
    // resize 与 move 并发发出：两次串行 await 会多让出 1–2 帧（真机上表现为展开瞬间轻微窜位）
    await Promise.all([win.resize(size.width, size.height), win.moveWindowTo(pos.x, pos.y)])
    capsuleX = pos.x
    capsuleY = pos.y
    capsuleExpanded = expanded
    AppStorage.setOrCreate<boolean>(CAPSULE_EXPANDED_KEY, expanded)
    capsuleRectText = size.width.toString() + 'x' + size.height.toString() +
      '@' + pos.x.toString() + ',' + pos.y.toString() +
      (expanded ? ' expanded' : ' collapsed')
    // 通知页面「窗口已落位」：页面在收起动画结束后收到它，把补偿位移清零（视觉连续）
    const tick: number | undefined = AppStorage.get<number>(CAPSULE_GEOMETRY_TICK_KEY)
    const nextTick: number = (tick === undefined ? 0 : tick) + 1
    AppStorage.setOrCreate<number>(CAPSULE_GEOMETRY_TICK_KEY, nextTick)
    logInfo('capsule geometry -> ' + capsuleRectText)
    return true
  } catch (e) {
    capsuleErr = 'resize:' + errText(e)
    logWarn('applyCapsuleGeometry failed: ' + capsuleErr)
    return false
  }
}

/** 展开/收起：展开先放大窗口再放行页面动画；收起先放行页面动画，动画结束后再缩窗口 */
export async function setCapsuleExpanded(expanded: boolean): Promise<boolean> {
  if (capsuleWindow === undefined || !capsuleCreated) {
    return false
  }
  if (capsuleExpanded === expanded) {
    return true
  }
  if (collapseTimer >= 0) {
    clearTimeout(collapseTimer)
    collapseTimer = -1
  }
  if (expanded) {
    // 窗口先放大并落位；applyCapsuleGeometry 末尾会写 CAPSULE_EXPANDED_KEY，
    // 页面据此在同一帧切到卡片布局并把内容按 S 平移（两张视图的交错动画由页面自己播）
    return await applyCapsuleGeometry(true)
  }
  // 1) 先让页面动画收起（窗口保持展开尺寸，期间多出来的区域透明）
  AppStorage.setOrCreate<boolean>(CAPSULE_EXPANDED_KEY, false)
  capsuleExpanded = false
  // 2) 动画结束后再把窗口缩回胶囊尺寸（并回到锚点）
  collapseTimer = setTimeout(() => {
    collapseTimer = -1
    void applyCapsuleGeometry(false)
  }, CAPSULE_EXPAND_ANIM_MS + 30) as number
  return true
}

/**
 * 创建悬浮窗（幂等）。
 * @param ctx UIAbilityContext（Index 的 shellContext）
 * @param show 创建后是否立即显示
 */
export async function createCapsule(ctx: common.Context, show: boolean): Promise<boolean> {
  if (capsuleCreated && capsuleWindow !== undefined) {
    if (show) {
      return showCapsule(ctx)
    }
    return true
  }
  try {
    if (!canIUse('SystemCapability.Window.SessionManager')) {
      capsuleErr = 'no_session_manager'
      logWarn('createCapsule: SystemCapability.Window.SessionManager not supported')
      return false
    }
    capsuleCtx = ctx
    loadPosition(ctx)
    // 显式类型化配置（ArkTS 对未类型化对象字面量更严格，这里按 window.Configuration 声明）
    const cfg: window.Configuration = {
      name: CAPSULE_WINDOW_NAME,
      windowType: window.WindowType.TYPE_FLOAT,
      ctx: ctx
    }
    const win: window.Window = await window.createWindow(cfg)
    capsuleWindow = win
    await win.setUIContent(CAPSULE_PAGE)
    // 显式声明可触 / 可获焦：官方《窗口焦点》明确「窗口失焦（WINDOW_INACTIVE）时无法接收用户输入
    // 事件（点击、按键）」，悬浮窗要能被点/拖就必须可获焦，这里显式设置避免设备默认值差异。
    try {
      await win.setWindowTouchable(true)
    } catch (e) {
      logWarn('setWindowTouchable failed: ' + errText(e))
    }
    try {
      await win.setWindowFocusable(true)
    } catch (e) {
      logWarn('setWindowFocusable failed: ' + errText(e))
    }
    // 圆角：单位 vp（不要再乘 density，这是旧实现踩过的坑）
    try {
      await win.setWindowCornerRadius(CAPSULE_RADIUS_VP)
    } catch (e) {
      logWarn('setWindowCornerRadius failed: ' + errText(e))
    }
    // 窗口阴影关掉：窗口比内容大，留下的矩形阴影会穿帮；光晕由页面组件自绘
    try {
      win.setWindowShadowRadius(0)
    } catch (e) {
      logWarn('setWindowShadowRadius failed: ' + errText(e))
    }
    // 窗口背景透明：光晕/圆角/底色全部由页面自绘（否则四角与光晕会被矩形窗口裁掉）
    try {
      win.setWindowBackgroundColor('#00000000')
    } catch (e) {
      logWarn('setWindowBackgroundColor failed: ' + errText(e))
    }
    // 输入链路诊断：记录窗口事件与焦点，配合页面触摸计数区分「事件没到窗口」与「页面命中链被吞」
    try {
      win.on('windowEvent', (ev: window.WindowEventType) => {
        capsuleWindowEvent = ev.toString()
        try {
          capsuleFocused = win.isFocused()
        } catch (e) {
          capsuleFocused = false
        }
        logInfo('capsule windowEvent=' + capsuleWindowEvent + ' focused=' + (capsuleFocused ? '1' : '0'))
      })
    } catch (e) {
      logWarn('bind windowEvent failed: ' + errText(e))
    }
    try {
      capsuleFocused = win.isFocused()
    } catch (e) {
      capsuleFocused = false
    }
    capsuleCreated = true
    capsuleVisible = false
    capsuleExpanded = false
    AppStorage.setOrCreate<boolean>(CAPSULE_EXPANDED_KEY, false)
    await applyCapsuleGeometry(false)
    rememberCapsuleRect(win)
    capsuleErr = ''
    logInfo('capsule created ' + capsuleRectText + ' id=' + capsuleWindowId.toString())
    if (show) {
      return showCapsule(ctx)
    }
    return true
  } catch (e) {
    capsuleErr = 'create:' + errText(e)
    logWarn('createCapsule failed ' + capsuleErr)
    return false
  }
}

/**
 * 显示悬浮窗（默认 focusOnShow:true，显示即获焦）。
 *
 * ⚠ 为什么必须获焦：官方《窗口焦点》原文「窗口焦点状态表示当前窗口是否能接收用户输入事件
 * （如点击、按键等）；WINDOW_INACTIVE：窗口失焦，无法接收输入」。曾用 focusOnShow:false
 * 避免切后台时抢焦点，结果悬浮窗「看得见点不动/拖不动」——这是输入事件根本到不了页面，
 * 不是命中链问题。全局悬浮窗没有 hideWindow()，隐藏只能 minimize()。
 */
export async function showCapsule(ctx?: common.Context): Promise<boolean> {
  const win: window.Window | undefined = capsuleWindow
  if (win === undefined) {
    return false
  }
  try {
    if (capsuleExpanded) {
      await applyCapsuleGeometry(false)
    }
    const opts: window.ShowWindowOptions = { focusOnShow: true }
    await win.showWindow(opts)
    // 记录实际焦点：f=0 说明窗口没获焦（输入事件到不了页面）
    try {
      capsuleFocused = win.isFocused()
    } catch (e) {
      capsuleFocused = false
    }
    capsuleVisible = true
    rememberCapsuleRect(win)
    capsuleErr = ''
    logInfo('capsule shown ' + capsuleRectText)
    return true
  } catch (e) {
    capsuleErr = 'show:' + errText(e)
    logWarn('showCapsule failed ' + capsuleErr)
    return false
  }
}

/** 隐藏悬浮窗（先收起再 minimize，下次显示保持收起态） */
export async function hideCapsule(): Promise<void> {
  const win: window.Window | undefined = capsuleWindow
  if (win === undefined) {
    return
  }
  try {
    if (collapseTimer >= 0) {
      clearTimeout(collapseTimer)
      collapseTimer = -1
    }
    if (capsuleExpanded) {
      await applyCapsuleGeometry(false)
    }
    rememberCapsuleRect(win)
    persistPosition()
    await win.minimize()
    capsuleVisible = false
    logInfo('capsule hidden ' + capsuleRectText)
  } catch (e) {
    capsuleErr = 'hide:' + errText(e)
    logWarn('hideCapsule failed ' + capsuleErr)
  }
}

/** 销毁悬浮窗（停采集时调用） */
export async function destroyCapsule(): Promise<void> {
  const win: window.Window | undefined = capsuleWindow
  capsuleWindow = undefined
  capsuleCreated = false
  capsuleVisible = false
  capsuleExpanded = false
  capsuleWindowId = -1
  if (collapseTimer >= 0) {
    clearTimeout(collapseTimer)
    collapseTimer = -1
  }
  AppStorage.setOrCreate<boolean>(CAPSULE_EXPANDED_KEY, false)
  if (win === undefined) {
    return
  }
  try {
    rememberCapsuleRect(win)
    persistPosition()
    await win.destroyWindow()
    logInfo('capsule destroyed')
  } catch (e) {
    capsuleErr = 'destroy:' + errText(e)
    logWarn('destroyCapsule failed ' + capsuleErr)
  }
}

// ---------------------------------------------------------------------------
// 自定义拖动（不再用 startMoving：它必须在 Down 同步调用，会与轻点展开抢手势）
// ---------------------------------------------------------------------------

let dragActive: boolean = false
let dragStartScreenX: number = 0
let dragStartScreenY: number = 0
let dragStartLeft: number = 0
let dragStartTop: number = 0
let dragLastX: number = 0
let dragLastY: number = 0
/**
 * moveWindowTo 合并：拖动时 Move 事件频率远高于窗口移动的完成速度。
 * 全部排队会让窗口滞后于手指，并在手指停下后继续「追尾」抖动；
 * 所以同时只允许一个请求在飞，期间只更新目标坐标，回来后若有新目标再发一次。
 */
let dragMoveBusy: boolean = false
let dragHasPending: boolean = false
let dragPendingX: number = 0
let dragPendingY: number = 0

/** 拖动开始：页面 onTouch Down 时调用，记下手势起点与窗口起点（displayX/Y：屏幕坐标，vp） */
export function beginCapsuleDrag(displayX: number, displayY: number): void {
  const win: window.Window | undefined = capsuleWindow
  if (win === undefined || !capsuleCreated) {
    return
  }
  let left: number = capsuleX
  let top: number = capsuleY
  try {
    const props: window.WindowProperties = win.getWindowProperties()
    const rect: window.Rect = props.windowRect
    if (rect.width > 0 && rect.height > 0) {
      left = rect.left
      top = rect.top
      capsuleX = rect.left
      capsuleY = rect.top
    }
  } catch (e) {
    logWarn('beginCapsuleDrag rect failed: ' + errText(e))
  }
  dragActive = true
  dragStartScreenX = displayX
  dragStartScreenY = displayY
  dragStartLeft = left
  dragStartTop = top
  dragLastX = left
  dragLastY = top
  dragHasPending = false
}

/** 拖动中：按手指位移移动窗口（纯 moveWindowTo，不参与系统拖拽语义） */
export function dragCapsuleMove(displayX: number, displayY: number): void {
  if (!dragActive) {
    return
  }
  const size: SizePx = windowSizePx(capsuleExpanded)
  const scr: ScreenSizePx = screenSizePx()
  let nx: number = dragStartLeft + (displayX - dragStartScreenX)
  let ny: number = dragStartTop + (displayY - dragStartScreenY)
  if (nx + size.width > scr.width) {
    nx = scr.width - size.width
  }
  if (nx < 0) {
    nx = 0
  }
  if (ny + size.height > scr.height) {
    ny = scr.height - size.height
  }
  if (ny < 0) {
    ny = 0
  }
  dragLastX = nx
  dragLastY = ny
  capsuleX = nx
  capsuleY = ny
  dragPendingX = nx
  dragPendingY = ny
  dragHasPending = true
  flushDragMove()
}

/** 把最新的目标坐标发出去；上一个请求未回来时只更新 pending */
function flushDragMove(): void {
  if (dragMoveBusy || !dragHasPending) {
    return
  }
  const win: window.Window | undefined = capsuleWindow
  if (win === undefined) {
    dragHasPending = false
    return
  }
  const tx: number = dragPendingX
  const ty: number = dragPendingY
  dragHasPending = false
  dragMoveBusy = true
  win.moveWindowTo(tx, ty).then(() => {
    dragMoveBusy = false
    flushDragMove()
  }).catch((e: BusinessError) => {
    dragMoveBusy = false
    logWarn('drag moveWindowTo failed: ' + (e.code ?? -1).toString())
  })
}

/** 拖动结束：把当前位置写成新锚点（之后展开/收起都围绕它） */
export function endCapsuleDrag(): void {
  if (!dragActive) {
    return
  }
  dragActive = false
  dragHasPending = false
  const size: SizePx = windowSizePx(capsuleExpanded)
  capsuleX = dragLastX
  capsuleY = dragLastY
  anchorCenterX = dragLastX + size.width / 2
  anchorCenterY = dragLastY + size.height / 2
  const win: window.Window | undefined = capsuleWindow
  if (win !== undefined) {
    // 收尾补一次：合并在途时最后一个目标可能还没发出去
    win.moveWindowTo(capsuleX, capsuleY).catch((e: BusinessError) => {
      logWarn('drag settle failed: ' + (e.code ?? -1).toString())
    })
    rememberCapsuleRect(win)
  }
  persistPosition()
  // 展开态被拖动后锚点变了：刷新补偿位移，收起动画才会落在「新锚点」而不是旧锚点
  publishAnimShift()
  logInfo('capsule dragged anchor=' + anchorCenterX.toString() + ',' + anchorCenterY.toString())
}

/** 兼容旧调用：系统级拖动（新页面已改用 begin/drag/end，不推荐再用） */
export function startCapsuleMoving(): void {
  const win: window.Window | undefined = capsuleWindow
  if (win === undefined) {
    return
  }
  win.startMoving().catch((e: BusinessError) => {
    logWarn('startMoving failed: ' + (e.code ?? -1).toString() + ':' + (e.message ?? ''))
  })
}

/** 兼容旧调用：结束系统级拖动并持久化位置 */
export function stopCapsuleMoving(): void {
  const win: window.Window | undefined = capsuleWindow
  if (win === undefined) {
    return
  }
  win.stopMoving().then(() => {
    rememberCapsuleRect(win)
    const size: SizePx = windowSizePx(capsuleExpanded)
    anchorCenterX = capsuleX + size.width / 2
    anchorCenterY = capsuleY + size.height / 2
    persistPosition()
  }).catch((e: BusinessError) => {
    logWarn('stopMoving failed: ' + (e.code ?? -1).toString() + ':' + (e.message ?? ''))
  })
}
