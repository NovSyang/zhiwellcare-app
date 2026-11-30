/** 通知特征由手机接收，写入特征由手机向透传模块发送。 */
export interface BleSerialProfile {
  serviceUuid: string
  notifyUuid: string
  writeUuid: string
}

export interface DongJingBleOptions {
  profile?: BleSerialProfile
  name?: string
}

/** 保留仅暴露 FFF6 的 ChipFresh 连接方式，实际数据仍需通过 IMU 握手。 */
export const CHIP_FRESH_FFF6_PROFILE: BleSerialProfile = {
  serviceUuid: 'fff6',
  notifyUuid: 'fff7',
  writeUuid: 'fff7',
}
export const CHIP_FRESH_ALTERNATE_WRITE_UUID = 'fff8'

/** ChipFresh 独立的串口服务使用 FFF1 通知、FFF2 无响应写入。 */
export const CHIP_FRESH_SERIAL_PROFILE: BleSerialProfile = {
  serviceUuid: 'fff0',
  notifyUuid: 'fff1',
  writeUuid: 'fff2',
}

/** 常见的 BLE 串口透传方式，具体硬件 UUID 可由小程序构建配置覆盖。 */
export const DONGJING_UART_PROFILES: readonly BleSerialProfile[] = [
  { serviceUuid: '6e400001-b5a3-f393-e0a9-e50e24dcca9e', notifyUuid: '6e400003-b5a3-f393-e0a9-e50e24dcca9e', writeUuid: '6e400002-b5a3-f393-e0a9-e50e24dcca9e' },
  { serviceUuid: 'ffe0', notifyUuid: 'ffe1', writeUuid: 'ffe1' },
]

/** 微信在不同手机上可能返回缩写或完整的 Bluetooth SIG UUID。 */
export function matchesUuid(uuid: string, expected: string): boolean {
  return normalizeUuid(uuid) === normalizeUuid(expected)
}

function normalizeUuid(uuid: string): string {
  const lower = uuid.trim().toLowerCase()
  const baseSuffix = '-0000-1000-8000-00805f9b34fb'
  if (/^[0-9a-f]{4}$/.test(lower)) return `0000${lower}${baseSuffix}`
  // 兼容仓库原有的 BS-BT91 完整 UUID，其他设备使用标准 Bluetooth 基础 UUID。
  return lower.replace(/^(0000ffe[459])-0000-1000-8000-00805f9a34fb$/, `$1${baseSuffix}`)
}
