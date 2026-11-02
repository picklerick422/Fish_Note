/**
 * 鱼记自动记忆 · 两态悬浮窗（页面层）
 *
 * 数据流：MemoryEngine 采集/分析时把状态写 AppStorage 'fishCapsuleSnapshot'（节流 400ms），
 * 本页面 @StorageProp 监听后刷新；窗口尺寸切换由 window/FloatCapsule.setCapsuleExpanded 负责。
 *
 * 两态（固定尺寸，绝不随内容变宽）：
 * - 收起 200×44vp：状态点 + 状态文案 + 等宽时长/帧数 + 待确认角标；整条可拖动，轻点展开；
 * - 展开 300×176vp：头部（状态/时长/关闭）→ 当前活动卡 → 最近 2 条 → 操作行（确认/暂停/打开）。
 *
 * 视觉（spec §8.1「仪器 × 光晕」）：
 * - 深墨底 #1D2939 + 品牌→AI 紫渐变发丝描边（1vp，外层 linearGradient + padding(1) 实现）；
 * - 光晕：窗口四周留了 20vp（GLOW_PAD_VP）专门给光晕，用 radialGradient + blur 自绘，
 *   窗口背景已设透明，所以光晕能真正“溢出”到桌面上（旧实现窗口=内容，光晕被矩形裁掉 ⇒ 看不到）；
 * - 等宽数字：时长/帧数用固定宽度 + tabular 风格，避免数字跳动导致排版抖动；
 * - 动效：只有「记录中」呼吸（1.6s×2=3.2s 往复），「分析中」紫点 1.2s×2=2.4s 明暗，其余静止；
 *   展开/收起 = 两视图交叉淡入 + 轻微缩放（300ms expo-out），窗口尺寸由窗口层同步只改尺寸不改中心。
 *
 * 交互（修 m00692 的三个问题）：
 * - 拖动 vs 轻点：Down 时记录起点并开始自定义拖动（moveWindowTo 跟手）；
 *   Move 位移超过 8vp 即判定为拖动；只有 Up 时且未超过阈值才触发展开 —— 想拖就拖，不会再误展开；
 * - 展开态只有「头部状态区」可拖动，右侧关闭按钮是独立 24×24 点击区，不会被裁切/误触；
 * - 动作通过 deep link（fishnote://）+ startAbility 唤起主窗口，路由由 Web 端消费。
 */
import { curves } from '@kit.ArkUI'
import { common, Want } from '@kit.AbilityKit'
import { BusinessError } from '@kit.BasicServicesKit'
import { hilog } from '@kit.PerformanceAnalysisKit'
import {
  beginCapsuleDrag,
  dragCapsuleMove,
  endCapsuleDrag,
  sendCapsuleDeepLink,
  setCapsuleExpanded
} from '../window/FloatCapsule'
import { pauseMemoryEngine } from '../memory/MemoryEngine'

const DOMAIN: number = 0x0000
const TAG: string = 'FishNoteCapsulePage'

/** 内容尺寸（vp）——必须与 window/FloatCapsule 的 CONTENT_* 常量一致 */
const CONTENT_W_VP: number = 200
const CONTENT_H_VP: number = 44
const CONTENT_EXPANDED_W_VP: number = 300
const CONTENT_EXPANDED_H_VP: number = 176
/** 窗口四周的光晕留白（vp）——必须与 window/FloatCapsule.GLOW_PAD_VP 一致 */
const GLOW_PAD_VP: number = 20
/** 拖动判定阈值（vp）：超过即视为拖动，Up 不再触发展开 */
const DRAG_THRESHOLD_VP: number = 8
/** 展开/收起动画时长（ms）——必须与 CAPSULE_EXPAND_ANIM_MS 一致 */
const EXPAND_ANIM_MS: number = 300

/** 悬浮窗底色（浅色桌面用 #1D2939，深色桌面 #151B23；主题判定不可靠时统一用深色 #1D2939） */
const CAPSULE_BG: string = '#1D2939'
/** 按下态底色：只做很轻微的一档提亮，作为「点到了」的即时反馈（也是触摸链路是否通的肉眼判据） */
const CAPSULE_BG_PRESSED: string = '#26374B'
const CAPSULE_BG_EXPANDED: string = '#1B2532'
const CAPSULE_TEXT: string = '#E6EAF0'
const CAPSULE_TEXT_SUB: string = '#A8B2C0'
const CAPSULE_TEXT_WEAK: string = '#7C8797'
const CAPSULE_CARD_BG: string = '#141F2B'
const CAPSULE_BTN_BG: string = '#22303F'

const COLOR_RECORDING: string = '#32D583'
const COLOR_ANALYZING: string = '#A78BFA'
const COLOR_PENDING: string = '#FDB022'
const COLOR_PAUSED: string = '#6B7686'
const COLOR_ERROR: string = '#F97066'

/** 描边渐变色（品牌蓝 → AI 紫，60–75% 透明度） */
const STROKE_FROM: string = '#B37DA2D4'
const STROKE_TO: string = '#B3A78BFA'

interface CapsuleRecentView {
  title: string
  time: string
  category: string
}

interface CapsuleViewState {
  state: string
  label: string
  startedAt: number
  count: number
  analyzed: number
  pending: number
  lastErr: string
  activity: string
  activityMeta: string
  recent: CapsuleRecentView[]
  /** Web 补充：今天待确认事件块数 */
  webPending: number
  /** Web 补充：最近事件块标题 */
  webActivity: string
  /** Web 补充：最近事件块分类 */
  webActivityMeta: string
}

function pad2(n: number): string {
  return n < 10 ? '0' + n.toString() : n.toString()
}

/** 本地日期键 YYYY-MM-DD（与 Web/MemoryStore 的 dateKey 一致） */
function todayKey(): string {
  const d = new Date()
  return d.getFullYear().toString() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

function fmtClock(ms: number): string {
  const total: number = Math.max(0, Math.floor(ms / 1000))
  const h: number = Math.floor(total / 3600)
  const m: number = Math.floor((total % 3600) / 60)
  const s: number = total % 60
  if (h > 0) {
    return h.toString() + ':' + pad2(m) + ':' + pad2(s)
  }
  return pad2(m) + ':' + pad2(s)
}

function stateColor(state: string): string {
  if (state === 'analyzing') {
    return COLOR_ANALYZING
  }
  if (state === 'pending') {
    return COLOR_PENDING
  }
  if (state === 'paused') {
    return COLOR_PAUSED
  }
  if (state === 'error') {
    return COLOR_ERROR
  }
  return COLOR_RECORDING
}

function stateLabel(state: string): string {
  if (state === 'analyzing') {
    return '分析中'
  }
  if (state === 'pending') {
    return '待确认'
  }
  if (state === 'paused') {
    return '已暂停'
  }
  if (state === 'error') {
    return '异常'
  }
  return '记录中'
}

/** 把 #RRGGBB 转成带透明度的 #AARRGGBB（光晕层用） */
function withAlpha(hex: string, alphaHex: string): string {
  if (hex.length === 7) {
    return '#' + alphaHex + hex.substring(1)
  }
  return hex
}

/** 异常原因翻译成人话（尽量短，悬浮窗一行放得下） */
function humanizeErr(lastErr: string): string {
  const e: string = lastErr === '' ? '' : lastErr.toLowerCase()
  if (e.indexOf('auth') >= 0 || e.indexOf('401') >= 0 || e.indexOf('403') >= 0) {
    return 'AI Key 未配置或被拒绝'
  }
  if (e.indexOf('404') >= 0) {
    return '接口地址不正确'
  }
  if (e.indexOf('http_400') >= 0 || e.indexOf('http_422') >= 0) {
    return '模型不支持图片或参数有误'
  }
  if (e.indexOf('config') >= 0 || e.indexOf('missing_baseurl') >= 0) {
    return 'AI 配置未下发'
  }
  if (e.indexOf('429') >= 0) {
    return '调用过于频繁'
  }
  if (e.indexOf('http_5') >= 0) {
    return 'AI 服务临时异常'
  }
  if (e.indexOf('model') >= 0) {
    return '模型名称不可用'
  }
  if (e.indexOf('timeout') >= 0 || e.indexOf('socket') >= 0) {
    return '网络超时'
  }
  if (e.indexOf('schema') >= 0) {
    return '返回结构不符合预期'
  }
  if (e.indexOf('empty') >= 0) {
    return '模型未返回内容'
  }
  if (e.indexOf('img_missing') >= 0) {
    return '这一帧截图不可用'
  }
  if (lastErr === '') {
    return '点开查看详情'
  }
  return lastErr.length > 18 ? lastErr.substring(0, 18) : lastErr
}

function asRecord(v: Object | undefined): Record<string, Object> | undefined {
  if (v === undefined || v === null) {
    return undefined
  }
  if (typeof v !== 'object') {
    return undefined
  }
  return v as Record<string, Object>
}

function recStr(rec: Record<string, Object> | undefined, key: string, def: string): string {
  if (rec === undefined) {
    return def
  }
  const v: Object = rec[key]
  if (typeof v === 'string') {
    return v as string
  }
  return def
}

function recNum(rec: Record<string, Object> | undefined, key: string, def: number): number {
  if (rec === undefined) {
    return def
  }
  const v: Object = rec[key]
  if (typeof v === 'number') {
    return v as number
  }
  return def
}

function emptyViewState(): CapsuleViewState {
  // 默认按「记录中」兜底：旧采集链路只写 fishCapsuleStatus、没有快照 JSON，
  // 此时悬浮窗至少展示旧的「自动记录中」，不能一上来就灰掉显示已暂停。
  const out: CapsuleViewState = {
    state: 'recording',
    label: '自动记录中',
    startedAt: 0,
    count: 0,
    analyzed: 0,
    pending: 0,
    lastErr: '',
    activity: '',
    activityMeta: '',
    recent: [],
    webPending: 0,
    webActivity: '',
    webActivityMeta: ''
  }
  return out
}

/** 解析 MemoryEngine 写入的快照 JSON，任何异常都退回空态（绝不崩浮窗） */
function parseSnapshot(json: string): CapsuleViewState {
  const out: CapsuleViewState = emptyViewState()
  if (json === '') {
    return out
  }
  try {
    const raw: Object = JSON.parse(json) as Object
    const rec: Record<string, Object> | undefined = asRecord(raw)
    if (rec === undefined) {
      return out
    }
    out.state = recStr(rec, 'state', 'paused')
    out.label = recStr(rec, 'label', stateLabel(out.state))
    out.startedAt = recNum(rec, 'startedAt', 0)
    out.count = recNum(rec, 'count', 0)
    out.analyzed = recNum(rec, 'analyzed', 0)
    out.pending = recNum(rec, 'pending', 0)
    out.lastErr = recStr(rec, 'lastErr', '')
    out.activity = recStr(rec, 'activity', '')
    out.activityMeta = recStr(rec, 'activityMeta', '')
    out.webPending = recNum(rec, 'webPending', 0)
    out.webActivity = recStr(rec, 'webActivity', '')
    out.webActivityMeta = recStr(rec, 'webActivityMeta', '')
    const recentRaw: Object = rec['recent']
    if (Array.isArray(recentRaw)) {
      const arr: Object[] = recentRaw as Object[]
      for (let i = 0; i < arr.length && i < 2; i++) {
        const item: Record<string, Object> | undefined = asRecord(arr[i])
        if (item === undefined) {
          continue
        }
        const rv: CapsuleRecentView = {
          title: recStr(item, 'title', ''),
          time: recStr(item, 'time', ''),
          category: recStr(item, 'category', '')
        }
        out.recent.push(rv)
      }
    }
  } catch (e) {
    hilog.warn(DOMAIN, TAG, 'parseSnapshot failed: %{public}s', String(e))
  }
  return out
}

@Entry
@Component
struct FloatCapsule {
  /** MemoryEngine 状态快照 JSON */
  @StorageProp('fishCapsuleSnapshot') @Watch('onSnapshotChanged') snapJson: string = ''
  /** 展开态由窗口层写 AppStorage，页面据此切换布局 */
  @StorageProp('fishCapsuleExpanded') @Watch('onExpandedChanged') expanded: boolean = false
  /** 旧采集链路的状态文本（兼容：没有快照 JSON 时用它兜底显示） */
  @StorageProp('fishCapsuleStatus') @Watch('onLegacyStatus') legacyStatus: string = ''

  @State capState: string = 'paused'
  @State capLabel: string = '已暂停'
  @State startedAt: number = 0
  @State count: number = 0
  @State analyzed: number = 0
  @State pending: number = 0
  @State lastErr: string = ''
  @State activity: string = ''
  @State activityMeta: string = ''
  @State recent: CapsuleRecentView[] = []
  /** Web 补充的待确认事件块数 / 最近活动（与原生 pending/activity 分开显示优先级） */
  @State webPending: number = 0
  @State webActivity: string = ''
  @State webActivityMeta: string = ''
  @State durationText: string = '00:00'
  /** 呼吸/明暗动效因子（1→0.35 往复） */
  @State glow: number = 1
  /** 按下态：触摸链路是否通的即时肉眼反馈（不依赖日志） */
  @State pressed: boolean = false
  /** 触摸计数：仅用于诊断（写入 AppStorage，设置页「胶囊矩形」一行会显示 t=N） */
  @State touchTick: number = 0
  /**
   * 展开/收起时的「内容补偿位移」（vp）= 收起中心 - 展开中心，由窗口层写 AppStorage 的
   * fishCapsuleShiftXvP/YvP。这里刻意不声明 @StorageProp：同一批 AppStorage 写入时，
   * @StorageProp 字段不保证在 @Watch 回调里已同步，补偿值直接读 AppStorage 权威值。
   * 窗口几何落位计数（fishCapsuleGeometryTick）在收起动画结束后到达，用于把补偿位移清零。
   */
  @StorageProp('fishCapsuleGeometryTick') @Watch('onGeometryTick') geometryTick: number = 0
  /** 补偿位移的当前值（作用在根 Stack 的 translate 上） */
  @State animShiftXvP: number = 0
  @State animShiftYvP: number = 0

  /** 拖动判定：按下点（px）+ 是否已经超过阈值 */
  private dragStartX: number = 0
  private dragStartY: number = 0
  private touchMoved: boolean = false
  private durationTimer: number = -1

  aboutToAppear(): void {
    this.applySnapshot(parseSnapshot(this.snapJson))
    this.updateDuration()
    this.durationTimer = setInterval(() => {
      this.updateDuration()
    }, 1000) as number
    this.startGlowAnimation()
  }

  aboutToDisappear(): void {
    if (this.durationTimer >= 0) {
      clearInterval(this.durationTimer)
      this.durationTimer = -1
    }
    // 停掉无限动画：把属性指回 1（新的非循环动画会覆盖旧的循环动画）
    this.getUIContext().animateTo({ duration: 1 }, () => {
      this.glow = 1
    })
  }

  onSnapshotChanged(): void {
    this.applySnapshot(parseSnapshot(this.snapJson))
    this.startGlowAnimation()
  }

  /** 旧链路（Index 原生采集）状态文本变化：仅在无快照时兜底显示 */
  onLegacyStatus(): void {
    if (this.snapJson === '') {
      this.capLabel = this.legacyStatus === '' ? '自动记录中' : this.legacyStatus
      this.capState = 'recording'
    }
  }

  /**
   * 展开态切换：做「补偿位移」的进出场。
   * - 展开：窗口已先放大并移位，此刻把内容瞬移 S 回去（视觉上还停在原胶囊位置），
   *   再和卡片动画一起把 S 归 0；
   * - 收起：内容从 0 平移到 S（动画期间窗口仍是展开尺寸，胶囊已经落在最终屏位），
   *   330ms 后窗口缩回并落位，onGeometryTick 再把 S 清零（此时清零不可见）。
   */
  onExpandedChanged(): void {
    // 直接读 AppStorage 而不是 this.shiftXvP：@StorageProp 的字段值不保证在 @Watch 回调里
    // 已完成同步（同一批 AppStorage 写入），读权威值才不会把补偿位移当成 0 而漏掉。
    const sx: number = AppStorage.get<number>('fishCapsuleShiftXvP') ?? 0
    const sy: number = AppStorage.get<number>('fishCapsuleShiftYvP') ?? 0
    if (sx === 0 && sy === 0) {
      // 没贴边：两个状态同心，无需补偿
      this.animShiftXvP = 0
      this.animShiftYvP = 0
      return
    }
    if (this.expanded) {
      this.animShiftXvP = sx
      this.animShiftYvP = sy
      // 下一帧再起动画：先让「瞬移 S」这一帧落地，否则动画起点会被判成 0
      setTimeout(() => {
        this.getUIContext().animateTo({
          duration: EXPAND_ANIM_MS,
          curve: curves.cubicBezierCurve(0.16, 1, 0.3, 1)
        }, () => {
          this.animShiftXvP = 0
          this.animShiftYvP = 0
        })
      }, 0)
    } else {
      setTimeout(() => {
        this.getUIContext().animateTo({
          duration: EXPAND_ANIM_MS,
          curve: curves.cubicBezierCurve(0.16, 1, 0.3, 1)
        }, () => {
          this.animShiftXvP = sx
          this.animShiftYvP = sy
        })
      }, 0)
      // 与窗口层「收起动画结束后缩窗口」的定时器对齐（+EXPAND_ANIM_MS+30ms）：
      // 窗口缩回的同时把补偿清零，避免出现「窗口已回到 C、内容还偏移 S」的那一帧（闪现）。
      // onGeometryTick 仍保留作兜底（幂等）。
      setTimeout(() => {
        if (!this.expanded) {
          this.animShiftXvP = 0
          this.animShiftYvP = 0
        }
      }, EXPAND_ANIM_MS + 30)
    }
  }

  /** 窗口几何落位：收起后把补偿位移清零（清零瞬间内容与窗口已对齐，用户看不到跳变） */
  onGeometryTick(): void {
    if (!this.expanded) {
      this.animShiftXvP = 0
      this.animShiftYvP = 0
    }
  }

  private applySnapshot(s: CapsuleViewState): void {
    this.capState = s.state === '' ? 'recording' : s.state
    this.capLabel = s.label === '' ? stateLabel(this.capState) : s.label
    if (this.snapJson === '' && this.legacyStatus !== '') {
      // 旧采集链路兼容：没有记忆引擎快照时展示旧状态文本
      this.capLabel = this.legacyStatus
      this.capState = 'recording'
    }
    this.startedAt = s.startedAt
    this.count = s.count
    this.analyzed = s.analyzed
    this.pending = s.pending
    this.lastErr = s.lastErr
    this.activity = s.activity
    this.activityMeta = s.activityMeta
    this.recent = s.recent
    this.webPending = s.webPending
    this.webActivity = s.webActivity
    this.webActivityMeta = s.webActivityMeta
    this.updateDuration()
  }

  /** 待确认角标：优先 Web 聚合的「今天待确认事件块数」，没有再用原生「待分析帧数」 */
  private pendingBadge(): number {
    return this.webPending > 0 ? this.webPending : this.pending
  }

  /** 当前活动：优先 Web 聚合的最近事件块标题，原生识别不出时兜底 */
  private currentActivity(): string {
    return this.webActivity !== '' ? this.webActivity : this.activity
  }

  private currentActivityMeta(): string {
    return this.webActivityMeta !== '' ? this.webActivityMeta : this.activityMeta
  }

  /** 收起态状态文案：自动记录中 → 记录中；异常/暂停沿用引擎给的 label */
  private collapsedLabel(): string {
    if (this.capState === 'recording' && this.capLabel === '自动记录中') {
      return '记录中'
    }
    return this.capLabel === '' ? stateLabel(this.capState) : this.capLabel
  }

  /** 活动卡标题：有识别结果用结果；否则按真实状态说明（不再一律「等待识别」） */
  private activityTitle(): string {
    const act: string = this.currentActivity()
    if (act !== '') {
      return act
    }
    if (this.capState === 'error') {
      return '分析失败'
    }
    if (this.capState === 'paused') {
      return '已暂停记录'
    }
    if (this.count > 0) {
      return '已采集 ' + this.count.toString() + ' 帧，等待分析'
    }
    return '等待识别当前活动…'
  }

  /** 活动卡副标题：识别结果有元信息用元信息；异常给原因；其余给分析进度 */
  private activitySubtitle(): string {
    const meta: string = this.currentActivityMeta()
    if (meta !== '') {
      return meta
    }
    if (this.capState === 'error') {
      return humanizeErr(this.lastErr)
    }
    if (this.analyzed > 0) {
      return '已分析 ' + this.analyzed.toString() + ' 段'
    }
    if (this.count > 0) {
      return '调用模型后自动出现记录'
    }
    return '正在准备第一拍截图'
  }

  private updateDuration(): void {
    if (this.startedAt <= 0) {
      this.durationText = '00:00'
      return
    }
    this.durationText = fmtClock(Date.now() - this.startedAt)
  }

  /** 记录中：1.6s 往复（3.2s 周期）；分析中：1.2s 往复（2.4s 周期）；其余静态 */
  private startGlowAnimation(): void {
    const st: string = this.capState
    if (st === 'recording') {
      this.glow = 1
      this.getUIContext().animateTo({
        duration: 1600,
        curve: Curve.EaseInOut,
        iterations: -1,
        playMode: PlayMode.Alternate
      }, () => {
        this.glow = 0.35
      })
    } else if (st === 'analyzing') {
      this.glow = 1
      this.getUIContext().animateTo({
        duration: 1200,
        curve: Curve.EaseInOut,
        iterations: -1,
        playMode: PlayMode.Alternate
      }, () => {
        this.glow = 0.4
      })
    } else {
      this.glow = 1
    }
  }

  private stateDotColor(): string {
    return stateColor(this.capState)
  }

  /**
   * 统一触摸处理：Down 开始自定义拖动，Move 跟手，Up 时若位移未超阈值才算轻点。
   * @param allowTap Up 时是否允许触发展开
   */
  private handleTouch(event: TouchEvent, allowTap: boolean): void {
    // 即时视觉反馈：按下提亮（用户能立刻看到“点到了”，也是排查触摸链路的肉眼判据）
    if (event.type === TouchType.Down) {
      this.pressed = true
      // 触摸链路诊断：确认事件真的到页面（设置页「胶囊矩形」一行末尾的 t=N 会递增）
      this.touchTick += 1
      AppStorage.setOrCreate<number>('fishCapsuleTouchTick', this.touchTick)
    } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
      this.pressed = false
    }
    hilog.info(DOMAIN, TAG, 'touch type=%{public}d allowTap=%{public}s', event.type, allowTap ? 'y' : 'n')
    // ⚠ Up/Cancel 时 fingers/touches 可能为空，先按事件类型分支，再取坐标
    if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
      endCapsuleDrag()
      if (event.type === TouchType.Up && allowTap && !this.touchMoved) {
        void setCapsuleExpanded(true)
      }
      return
    }
    if (event.touches.length === 0) {
      return
    }
    const t: TouchObject = event.touches[0]
    // displayX/displayY 单位是 vp、坐标系是「整块屏幕」（screenX/screenY 自 API10 起废弃且是
    // 窗口相对坐标：窗口一移动读数就反向变化，会造成拖动正反馈抖动，绝不能用于拖动）。
    const xPx: number = this.getUIContext().vp2px(t.displayX)
    const yPx: number = this.getUIContext().vp2px(t.displayY)
    if (event.type === TouchType.Down) {
      this.dragStartX = xPx
      this.dragStartY = yPx
      this.touchMoved = false
      beginCapsuleDrag(xPx, yPx)
      return
    }
    if (event.type === TouchType.Move) {
      if (!this.touchMoved) {
        const thresholdPx: number = this.getUIContext().vp2px(DRAG_THRESHOLD_VP)
        if (Math.abs(xPx - this.dragStartX) > thresholdPx || Math.abs(yPx - this.dragStartY) > thresholdPx) {
          this.touchMoved = true
          // 越过阈值才开始真正移动窗口：把拖动起点重置到当前位置，避免窗口「跳一下」；
          // 阈值内的微小抖动不动窗口，也就不会在反复轻点时让胶囊缓慢漂移。
          endCapsuleDrag()
          beginCapsuleDrag(xPx, yPx)
        }
        return
      }
      dragCapsuleMove(xPx, yPx)
    }
  }

  /** 唤起主窗口并把路由通过 AppStorage 交给 Index 转发给 Web */
  private openMainWindow(uri: string): void {
    try {
      sendCapsuleDeepLink(uri)
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'sendCapsuleDeepLink failed: %{public}s', String(e))
    }
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext
      if (ctx === undefined || ctx === null) {
        return
      }
      const want: Want = {
        bundleName: ctx.applicationInfo.name,
        abilityName: 'EntryAbility',
        uri: uri
      }
      ctx.startAbility(want).catch((e: BusinessError) => {
        hilog.warn(DOMAIN, TAG, 'startAbility failed: %{public}d %{public}s', e.code ?? -1, e.message ?? '')
      })
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'openMainWindow failed: %{public}s', String(e))
    }
  }

  private onConfirmToday(): void {
    this.openMainWindow('fishnote://confirm?date=' + todayKey())
  }

  private onPauseOneHour(): void {
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext
      if (ctx !== undefined && ctx !== null) {
        pauseMemoryEngine(ctx, 60)
      }
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'pauseMemoryEngine failed: %{public}s', String(e))
    }
    this.openMainWindow('fishnote://pause?minutes=60')
  }

  private onOpenMemory(): void {
    this.openMainWindow('fishnote://openMemory?date=' + todayKey())
  }

  // ------------------------------------------------------------------
  // 光晕层：与内容同尺寸的圆角矩形 + 大半径 blur。
  // ⚠ 不要再用 radialGradient 铺满窗口：radius 大于组件尺寸时渐变断点落在组件外，
  //   整块会被中间色填满，blur 后变成「圆角矩形色块」（m01074 真实事故）。
  //   现在光晕的「形」= 胶囊/卡片的轮廓本身，blur 只负责把它向外扩散成柔光。
  // ------------------------------------------------------------------

  @Builder
  glowLayer() {
    Column()
      .width(this.expanded ? CONTENT_EXPANDED_W_VP : CONTENT_W_VP)
      .height(this.expanded ? CONTENT_EXPANDED_H_VP : CONTENT_H_VP)
      .borderRadius(this.expanded ? 22 : CONTENT_H_VP / 2)
      .backgroundColor(withAlpha(this.stateDotColor(), this.expanded ? '26' : '30'))
      .blur(this.expanded ? 30 : 24)
      .opacity(this.glow)
      .animation({ duration: EXPAND_ANIM_MS, curve: curves.cubicBezierCurve(0.16, 1, 0.3, 1) })
  }

  // ------------------------------------------------------------------
  // 收起态 200×44
  // ------------------------------------------------------------------

  @Builder
  collapsedView() {
    Column() {
      Row() {
        Circle({ width: 8, height: 8 })
          .fill(this.stateDotColor())
          .opacity(this.glow)
          .margin({ right: 7 })
        Text(this.collapsedLabel())
          .fontSize(12)
          .fontColor(CAPSULE_TEXT)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
        Text(this.durationText)
          .fontSize(10)
          .fontColor(CAPSULE_TEXT_SUB)
          .letterSpacing(0.2)
          .maxLines(1)
          .margin({ left: 6 })
        Text('· ' + this.count.toString())
          .fontSize(10)
          .fontColor(CAPSULE_TEXT_WEAK)
          .letterSpacing(0.2)
          .maxLines(1)
          .margin({ left: 4 })
        if (this.pendingBadge() > 0) {
          Text(this.pendingBadge().toString())
            .fontSize(9)
            .fontColor(COLOR_PENDING)
            .textAlign(TextAlign.Center)
            .height(14)
            .constraintSize({ minWidth: 14 })
            .borderRadius(7)
            .backgroundColor('#33FDB022')
            .margin({ left: 6 })
        }
      }
      .width('100%')
      .height('100%')
      .padding({ left: 13, right: 12, top: 0, bottom: 0 })
      .borderRadius(CONTENT_H_VP / 2 - 1)
      .backgroundColor(this.pressed ? CAPSULE_BG_PRESSED : CAPSULE_BG)
    }
    .width(CONTENT_W_VP)
    .height(CONTENT_H_VP)
    .padding(1)
    .borderRadius(CONTENT_H_VP / 2)
    .linearGradient({
      angle: 135,
      colors: [[STROKE_FROM, 0.0], [STROKE_TO, 1.0]]
    })
    // 紧贴轮廓的一层窄光晕：blur 层负责柔光，shadow 负责「贴边发亮」的仪器感
    .shadow({
      radius: 18,
      color: withAlpha(this.stateDotColor(), '4D'),
      offsetX: 0,
      offsetY: 0
    })
    .opacity(this.expanded ? 0 : 1)
    .scale(this.expanded ? { x: 0.96, y: 0.96 } : { x: 1, y: 1 })
    // ⚠ 必须用 BLOCK_DESCENDANTS，不能用 None：
    // HitTestMode.Default 的子树「自身命中会阻塞兄弟节点」——两个状态视图常驻时，
    // 不可见的展开态卡片子树（活动卡/最近列表，默认 Default）会把落在胶囊上的按压吞掉，
    // 表现就是「看得见、点不动、拖不动」。BLOCK_DESCENDANTS（API20+）＝自身与所有后代
    // 都不参与触摸测试，且不影响兄弟/祖先，正好用于「非激活态整棵子树退出命中链」。
    .hitTestBehavior(this.expanded ? HitTestMode.BLOCK_DESCENDANTS : HitTestMode.Default)
    .animation({ duration: EXPAND_ANIM_MS, curve: curves.cubicBezierCurve(0.16, 1, 0.3, 1) })
    .onTouch((event: TouchEvent) => {
      this.handleTouch(event, true)
    })
  }

  // ------------------------------------------------------------------
  // 展开态 300×176
  // ------------------------------------------------------------------

  @Builder
  recentRow(item: CapsuleRecentView) {
    Row() {
      Text(item.time)
        .fontSize(10)
        .fontColor(CAPSULE_TEXT_WEAK)
        .letterSpacing(0.2)
        .width(40)
        .maxLines(1)
      Text(item.title)
        .fontSize(11)
        .fontColor(CAPSULE_TEXT_SUB)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)
      Text(item.category)
        .fontSize(9)
        .fontColor(CAPSULE_TEXT_WEAK)
        .maxLines(1)
        .margin({ left: 6 })
    }
    .width('100%')
    .height(17)
  }

  @Builder
  expandedView() {
    Column() {
      Column() {
      // 头部：状态区可拖动；右侧关闭按钮独立 24×24（不再用会被裁切的字符）
      Row() {
        Row() {
          Circle({ width: 8, height: 8 })
            .fill(this.stateDotColor())
            .opacity(this.glow)
            .margin({ right: 7 })
          Text(this.collapsedLabel())
            .fontSize(12)
            .fontColor(CAPSULE_TEXT)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .flexShrink(1)
          Text(this.durationText)
            .fontSize(10)
            .fontColor(CAPSULE_TEXT_SUB)
            .letterSpacing(0.2)
            .maxLines(1)
            .margin({ left: 6 })
        }
        .layoutWeight(1)
        .height(24)
        .onTouch((event: TouchEvent) => {
          this.handleTouch(event, false)
        })

        Text('×')
          .fontSize(16)
          .fontColor(CAPSULE_TEXT_WEAK)
          .textAlign(TextAlign.Center)
          .width(24)
          .height(24)
          .borderRadius(12)
          .backgroundColor('#00000000')
          .onClick(() => {
            void setCapsuleExpanded(false)
          })
      }
      .width('100%')
      .height(24)

      // 当前活动卡（44）
      Column() {
        Text(this.activityTitle())
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.currentActivity() === '' && this.capState !== 'error' ? CAPSULE_TEXT_SUB : CAPSULE_TEXT)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
        Text(this.activitySubtitle())
          .fontSize(10)
          .fontColor(this.capState === 'error' ? COLOR_ERROR : CAPSULE_TEXT_WEAK)
          .margin({ top: 2 })
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
      }
      .alignItems(HorizontalAlign.Start)
      .justifyContent(FlexAlign.Center)
      .width('100%')
      .height(44)
      .padding({ left: 10, right: 10 })
      .margin({ top: 6 })
      .borderRadius(10)
      .backgroundColor(CAPSULE_CARD_BG)

      // 最近 2 条（34）
      Column() {
        if (this.recent.length === 0) {
          Text(this.capState === 'error' ? '最近一次分析失败，已保留原图待重试' : '暂无记录')
            .fontSize(10)
            .fontColor(CAPSULE_TEXT_WEAK)
            .height(34)
            .width('100%')
        } else {
          ForEach(this.recent, (item: CapsuleRecentView) => {
            this.recentRow(item)
          }, (item: CapsuleRecentView) => item.time + item.title)
        }
      }
      .alignItems(HorizontalAlign.Start)
      .justifyContent(FlexAlign.Center)
      .width('100%')
      .height(34)
      .margin({ top: 6 })

      Blank()

      // 操作行（28）
      Row({ space: 6 }) {
        Text(this.pendingBadge() > 0 ? ('确认今日记忆 ' + this.pendingBadge().toString()) : '确认今日记忆')
          .fontSize(11)
          .fontColor(COLOR_PENDING)
          .textAlign(TextAlign.Center)
          .height(28)
          .layoutWeight(1)
          .borderRadius(14)
          .backgroundColor(CAPSULE_BTN_BG)
          .maxLines(1)
          .onClick(() => {
            this.onConfirmToday()
          })
        Text('暂停1小时')
          .fontSize(11)
          .fontColor(CAPSULE_TEXT_SUB)
          .textAlign(TextAlign.Center)
          .height(28)
          .layoutWeight(1)
          .borderRadius(14)
          .backgroundColor(CAPSULE_BTN_BG)
          .maxLines(1)
          .onClick(() => {
            this.onPauseOneHour()
          })
        Text('打开')
          .fontSize(11)
          .fontColor(COLOR_ANALYZING)
          .textAlign(TextAlign.Center)
          .height(28)
          .layoutWeight(1)
          .borderRadius(14)
          .backgroundColor(CAPSULE_BTN_BG)
          .maxLines(1)
          .onClick(() => {
            this.onOpenMemory()
          })
      }
      .width('100%')
      .height(28)
      }
      .width('100%')
      .height('100%')
      .padding({ left: 12, right: 12, top: 10, bottom: 10 })
      .borderRadius(21)
      .backgroundColor(CAPSULE_BG_EXPANDED)
    }
    .width(CONTENT_EXPANDED_W_VP)
    .height(CONTENT_EXPANDED_H_VP)
    .padding(1)
    .borderRadius(22)
    .linearGradient({ angle: 135, colors: [[STROKE_FROM, 0.0], [STROKE_TO, 1.0]] })
    // 贴边窄光晕（与收起态同款，半径随卡片放大一点）
    .shadow({
      radius: 24,
      color: withAlpha(this.stateDotColor(), '47'),
      offsetX: 0,
      offsetY: 0
    })
    .opacity(this.expanded ? 1 : 0)
    .scale(this.expanded ? { x: 1, y: 1 } : { x: 0.94, y: 0.94 })
    // 与收起态对称：未展开时整棵卡片子树退出触摸测试（理由同上）
    .hitTestBehavior(this.expanded ? HitTestMode.Default : HitTestMode.BLOCK_DESCENDANTS)
    .animation({ duration: EXPAND_ANIM_MS, curve: curves.cubicBezierCurve(0.16, 1, 0.3, 1) })
  }

  build() {
    Stack() {
      // 光晕在下，内容在上
      this.glowLayer()
      this.collapsedView()
      this.expandedView()
    }
    .width('100%')
    .height('100%')
    .padding(GLOW_PAD_VP)
    .backgroundColor('#00000000')
    // 贴边展开/收起时补偿「展开态被夹回屏内」造成的内容中心差（窗口几何瞬变，靠页面平移对齐）
    .translate({ x: this.animShiftXvP, y: this.animShiftYvP })
    // 诊断：窗口层把触摸事件分发到页面时至少会到这里（真机排查用；不参与交互逻辑）
    .onTouch((event: TouchEvent) => {
      if (event.type === TouchType.Down) {
        hilog.info(DOMAIN, TAG, 'root touch down')
      }
    })
  }
}
