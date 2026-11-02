/**
 * 页面进入动效的唯一真源（规范见 AGENTS.md「页面进入动效」）。
 *
 * 设计意图：鱼记是「打开一页去读/写」的工具型应用，切换反馈只该是「内容到位了」，
 * 不该是「页面表演了」。所以全应用只有一种进入语言——
 *   舞台（Layout 包住所有路由页）：整页上浮 8px + 淡入，220ms expo-out；
 *   页内（可选、受控）：同方向 y ≤8px、160ms、40ms 一阶、最多 4 阶（最晚 280ms 收完）。
 *
 * 红线：
 *  1. 禁止在任何页面里新写入场用的时长/缓动/位移字面量，一律从这里取。
 *  2. 页内不得出现 x 方向位移（左右滑动是「层级位移」的语义，与「进了一页」冲突）。
 *  3. 「数据表达 / 交互反馈」类动画（图表绘制、数字滚动、列表增删、抽屉弹窗的进出）
 *     不属于本规范，它们各自的既有参数不动。
 */

/** 全应用统一的「出」缓动：expo-out 的近似贝塞尔 */
export const MOTION_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1]

/** 同一条缓动的 CSS 写法：给只能用 CSS transition 的滑动指示条/轻量过渡复用，避免另写字面量 */
export const MOTION_EASE_CSS = `cubic-bezier(${MOTION_EASE.join(',')})`

/** 舞台：整页入场（仅 Layout 使用） */
export const PAGE_ENTER_OFFSET = 8
export const PAGE_ENTER_DURATION = 0.22
export const PAGE_ENTER = {
  initial: { opacity: 0, y: PAGE_ENTER_OFFSET },
  animate: { opacity: 1, y: 0 },
  transition: { duration: PAGE_ENTER_DURATION, ease: MOTION_EASE },
}

/** 页内错峰：位移上限、单元素时长、每阶间隔、最大阶数 */
export const INNER_OFFSET = 8
export const INNER_DURATION = 0.16
export const INNER_STAGGER = 0.04
export const INNER_MAX_STEPS = 4

/** 第 step 阶（0 起）的延迟秒数，超过阶梯上限即封顶 */
export function innerDelay(step = 0): number {
  const s = Math.min(Math.max(Math.floor(step), 0), INNER_MAX_STEPS - 1)
  return s * INNER_STAGGER
}

/** 页内元素的入场 props（直接展开到 motion 组件上） */
export function innerEnter(step = 0) {
  return {
    initial: { opacity: 0, y: INNER_OFFSET },
    animate: { opacity: 1, y: 0 },
    transition: { delay: innerDelay(step), duration: INNER_DURATION, ease: MOTION_EASE },
  }
}
