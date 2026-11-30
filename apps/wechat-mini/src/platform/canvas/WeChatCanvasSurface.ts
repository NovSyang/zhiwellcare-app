import Taro from '@tarojs/taro'
import { readImmersiveWindow } from '../ImmersiveLayout'

export interface CanvasSurface {
  node: Taro.Canvas
  width: number
  height: number
}

const CANVAS_QUERY_TIMEOUT_MS = 350
const CANVAS_ATTEMPTS = 5
const CANVAS_RETRY_MS = 90

/** 训练和回放都按原生节点尺寸绘图，设备像素比统一在此处理。 */
export function queryCanvasSurface(selector: string): Promise<CanvasSurface> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  return new Promise<CanvasSurface>((resolve, reject) => {
    // 原生查询没有回调时也要结束本次等待，界面才能显示重试入口。
    timeout = setTimeout(() => reject(new Error('读取画布超时，请重试。')), CANVAS_QUERY_TIMEOUT_MS)
    const query = Taro.createSelectorQuery()
    query.select(selector).fields({ node: true, size: true })
    query.exec((result) => {
      const canvas = result?.[0] as CanvasSurface | null | undefined
      if (!canvas?.node || !Number.isFinite(canvas.width) || canvas.width <= 0
        || !Number.isFinite(canvas.height) || canvas.height <= 0) reject(new Error('画布尚未就绪，请重试。'))
      else resolve(canvas)
    })
  }).finally(() => clearTimeout(timeout))
}

/** 等待旋转提交。iPad 分屏窗口可能始终窄于高度，最终使用有效的实际尺寸。 */
export async function waitForCanvasSurface(
  selector: string, isCurrent: () => boolean, orientation?: 'landscape',
): Promise<CanvasSurface | null> {
  for (let attempt = 0; attempt < CANVAS_ATTEMPTS && isCurrent(); attempt += 1) {
    const lastAttempt = attempt === CANVAS_ATTEMPTS - 1
    try {
      const surface = await queryCanvasSurface(selector)
      if (!isCurrent()) return null
      if (orientation !== 'landscape' || surface.width >= surface.height || lastAttempt) return surface
    } catch (failure) {
      if (!isCurrent()) return null
      if (lastAttempt) throw failure
    }
    await new Promise<void>((resolve) => setTimeout(resolve, CANVAS_RETRY_MS))
  }
  return null
}

/** 设置物理像素缓冲区，业务绘图仍然使用逻辑像素。 */
export function prepareCanvas(surface: CanvasSurface): CanvasRenderingContext2D {
  const scale = Math.min(2, Math.max(1, readImmersiveWindow().pixelRatio || 1))
  surface.node.width = Math.round(surface.width * scale)
  surface.node.height = Math.round(surface.height * scale)
  const context = surface.node.getContext('2d') as CanvasRenderingContext2D
  if (!context) throw new Error('当前环境无法创建 2D 画布。')
  context.scale(scale, scale)
  return context
}
