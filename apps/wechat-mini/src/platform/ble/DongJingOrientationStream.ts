import type { SensorDataPacket, SensorFrame, SensorOrientationStream } from '../../../../../src/core/shared'

const HEADER = 0x5a
const TAIL = 0xed
const BROADCAST_ID = 0x00
const COMMAND = { rate: 0x03, format: 0x04, orientation: 0x05 } as const
const EULER_LENGTH = 11
const QUATERNION_LENGTH = 13
const REPLY_LENGTHS: readonly (readonly number[])[] = [[], [6], [6], [7], [6], [EULER_LENGTH, QUATERNION_LENGTH], [5]]
const REPLY_TIMEOUT_MS = 1_500
// 没有频率回显时，要求多个时刻的有效姿态，避免把一次积压通知当成实时流。
const LIVE_EULER_SAMPLES = 3

/** 同一通知通道存在多个写法时，等待格式应答或有效的欧拉角帧。 */
type ConfirmWriteChannel = (confirmEuler: () => Promise<void>) => Promise<void>

/**
 * DongJing-S/N V1.1 通过透传发送串口原始字节。
 * 帧结构为 5A、设备 ID、总长、命令、数据、ED，通知边界不等于帧边界。
 */
export class DongJingOrientationStream implements SensorOrientationStream {
  readonly protocol = 'dongjing'
  private readonly buffer: number[] = []
  private acceptReply?: (bytes: Uint8Array, frame: SensorFrame | null) => void
  private cancelReply?: () => void
  private orientationReady = false
  private previousRoll?: number

  constructor(private readonly confirmWriteChannel?: ConfirmWriteChannel) {}

  async initialize(write: (data: Uint8Array) => Promise<void>): Promise<void> {
    // 已在输出 0x05 欧拉角的设备，可能不会单独回传 0x04 格式应答。
    const confirmEuler = () => this.exchange(write, COMMAND.format, [0],
      (bytes, frame) => (bytes[3] === COMMAND.format && bytes[4] === 0) || frame !== null,
      'DongJing 未确认欧拉角格式，请检查透传模块和串口配置。')
    if (this.confirmWriteChannel) await this.confirmWriteChannel(confirmEuler)
    else await confirmEuler()

    // 仍请求 50Hz，接受回显后的姿态，或在没有回显时确认实时欧拉角流。
    let rateAcknowledged = false
    let lastSampleAt: number | undefined
    let liveSamples = 0
    await this.exchange(write, COMMAND.rate, [0, 50], (bytes, frame) => {
      if (bytes[3] === COMMAND.rate && bytes[4] === 0 && bytes[5] === 50) rateAcknowledged = true
      if (!frame) return false
      if (frame.timestamp !== lastSampleAt) {
        lastSampleAt = frame.timestamp
        liveSamples += 1
      }
      this.orientationReady = rateAcknowledged || liveSamples >= LIVE_EULER_SAMPLES
      return this.orientationReady
    }, 'DongJing 未收到持续的欧拉角姿态，请检查数据通知。')
  }

  push({ data, timestamp }: SensorDataPacket): Array<{ frame: SensorFrame; bytes: Uint8Array }> {
    this.buffer.push(...data)
    const frames: Array<{ frame: SensorFrame; bytes: Uint8Array }> = []
    while (this.buffer.length) {
      const start = this.buffer.indexOf(HEADER)
      if (start < 0) {
        this.buffer.length = 0
        break
      }
      if (start > 0) this.buffer.splice(0, start)
      if (this.buffer.length < 4) break

      const length = this.buffer[2]
      const command = this.buffer[3]
      if (!REPLY_LENGTHS[command]?.includes(length)) {
        this.buffer.shift()
        continue
      }
      if (this.buffer.length < length) break
      if (this.buffer[length - 1] !== TAIL) {
        this.buffer.shift()
        continue
      }

      const bytes = Uint8Array.from(this.buffer.splice(0, length))
      const frame = command === COMMAND.orientation && length === EULER_LENGTH
        ? this.decodeEuler(bytes, timestamp) : null
      // 配置期间先用姿态验证链路，通过后再向校准和训练发布。
      this.acceptReply?.(bytes, frame)
      if (frame && this.orientationReady) frames.push({ frame, bytes })
    }
    return frames
  }

  reset(): void {
    this.cancelReply?.()
    this.buffer.length = 0
    this.orientationReady = false
    this.previousRoll = undefined
  }

  /** 按协议 0x06 对俯仰、航向、横滚的顺序说明，转成共享帧的绕 X、Y、Z 角度。 */
  private decodeEuler(bytes: Uint8Array, timestamp: number): SensorFrame | null {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const pitch = view.getInt16(4) / 100
    const roll = view.getInt16(8) / 100
    if (Math.abs(pitch) > 90 || Math.abs(roll) > 180) return null

    // 横滚越过 ±180° 时在原始姿态中延续当前方向。
    const angleX = this.previousRoll === undefined
      ? roll : roll + 360 * Math.round((this.previousRoll - roll) / 360)
    this.previousRoll = angleX
    // 说明书的航向角上限为 360°，高于 int16 以 0.01° 为单位的正数上限。
    const unsignedHeading = view.getUint16(6) / 100
    const angleZ = unsignedHeading <= 360 ? unsignedHeading : (view.getInt16(6) / 100 + 360) % 360
    // 实测佩戴朝向下，航向减小时向右，俯仰减小时向前。三个原始角仍供调试查看。
    return {
      angleX, angleY: pitch, angleZ,
      trainingAngles: { horizontalDeg: -angleZ, verticalDeg: -pitch },
      accX: 0, accY: 0, accZ: 0, gyroX: 0, gyroY: 0, gyroZ: 0, timestamp,
    }
  }

  /** 先监听回包再写入，BLE 通知有可能早于写入回调到达。 */
  private async exchange(
    write: (data: Uint8Array) => Promise<void>,
    command: number,
    payload: number[],
    matches: (bytes: Uint8Array, frame: SensorFrame | null) => boolean,
    timeoutMessage: string,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let finished = false
    let startTimeout: () => void
    const reply = new Promise<void>((resolve, reject) => {
      this.acceptReply = (bytes, frame) => { if (matches(bytes, frame)) resolve() }
      this.cancelReply = () => reject(new Error('DongJing 连接已中断。'))
      startTimeout = () => { timer = setTimeout(() => reject(new Error(timeoutMessage)), REPLY_TIMEOUT_MS) }
    })
    const request = Uint8Array.of(HEADER, BROADCAST_ID, payload.length + 5, command, ...payload, TAIL)
    const send = async () => {
      await write(request)
      // 蓝牙写入有自己的超时，回包计时从写入完成起算。
      if (!finished) startTimeout()
    }
    try {
      await Promise.all([reply, send()])
    } finally {
      finished = true
      clearTimeout(timer)
      this.acceptReply = undefined
      this.cancelReply = undefined
    }
  }
}
