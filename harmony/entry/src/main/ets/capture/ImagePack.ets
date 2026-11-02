/**
 * 画面 → 送 Web 的 JPEG dataUrl。
 *
 * 从 Index.ets 抽出来的公共件：截图链路（screenshot.capture）与新加的录屏链路
 * （OH_AVScreenCapture 原始帧）都要用它，避免两份实现漂移。
 */
import { image } from '@kit.ImageKit'
import { util } from '@kit.ArkTS'
import { BusinessError } from '@kit.BasicServicesKit'
import { hilog } from '@kit.PerformanceAnalysisKit'

const DOMAIN = 0x0000
const TAG = 'FishNoteCapture'

/** 送 Web / Vision 的图片最长边（与 Web 侧 captureCollector.VISION_MAX_EDGE 保持一致） */
export const CAPTURE_MAX_EDGE = 1568
/** 送 Web 的 JPEG 质量 */
export const CAPTURE_JPEG_QUALITY = 80

/**
 * 把 PixelMap 压成「最长边 1568 的 JPEG」base64 dataUrl。
 *
 * 为什么必须压：
 *  - 过桥：runJavaScript 要推一个 3–8MB 的 base64 字符串，ArkWeb 解析极慢，后台更是经常推不进去；
 *  - 内存：后台补传队列（最多 PENDING_CAPTURE_MAX 条）会堆到上百 MB，是后台进程被系统回收的头号嫌疑；
 *  - 下游：Web 侧在调 Vision 前本来就要缩到 1568px，原生先缩可省掉一整轮解码 + canvas 重绘。
 */
export async function packCaptureDataUrl(pm: image.PixelMap): Promise<string> {
  try {
    const info = pm.getImageInfoSync()
    const longEdge = Math.max(info.size.width, info.size.height)
    if (longEdge > CAPTURE_MAX_EDGE) {
      const scale = CAPTURE_MAX_EDGE / longEdge
      await pm.scale(scale, scale)
    }
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'packCaptureDataUrl: scale skipped %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
  }
  const packer = image.createImagePacker()
  try {
    const opts: image.PackingOption = { format: 'image/jpeg', quality: CAPTURE_JPEG_QUALITY }
    const buf: ArrayBuffer = await packer.packToData(pm, opts)
    const b64: string = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf))
    return 'data:image/jpeg;base64,' + b64
  } finally {
    packer.release()
  }
}
