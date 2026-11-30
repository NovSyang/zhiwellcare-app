import type { SensorDataPacket } from './SensorDevice'
import type { SensorFrame } from './SensorFrame'

/** 串口透传协议负责设备初始化和姿态解析，共享服务负责校准与训练。 */
export interface SensorOrientationStream {
  readonly protocol: 'dongjing'
  initialize(write: (data: Uint8Array) => Promise<void>): Promise<void>
  push(packet: SensorDataPacket): Array<{ frame: SensorFrame; bytes: Uint8Array }>
  reset(): void
}
