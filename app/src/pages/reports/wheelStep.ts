/**
 * 滚轮「一格」语义（卡片堆 / 收录索引共用）：
 * - 鼠标滚轮一次事件＝一格（Chrome 一格 100px，部分设备 120px），阈值取 50px，
 *   只要单次事件位移超过它就算一格 —— 不再按累计量换算，避免「滚两格只走一格」。
 * - 触控板 / 平滑滚轮是连续的几十像素小位移，才走累计（WHEEL_STEP）。
 */
export const WHEEL_NOTCH = 50
export const WHEEL_STEP = 60

/** 归一化滚轮位移到像素：处理行（deltaMode=1）与页（deltaMode=2）模式 */
export function wheelDeltaPx(e: WheelEvent): number {
  const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1
  const raw = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX
  return raw * unit
}
