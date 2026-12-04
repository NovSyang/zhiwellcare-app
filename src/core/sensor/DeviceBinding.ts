import type { IKeyValueStore } from '../storage/IKeyValueStore'
import { StorageKeys } from '../storage/StorageKeys'
import type { SensorDevice } from './SensorDevice'
import { normalizeMountingMode, type SensorMountingMode } from './SensorMountingMode'
import type { SensorProductType, SensorProtocol } from './SensorProductType'

/** 最近一次成功连接设备的可恢复标识，不假定设备 ID 永远稳定。 */
export interface DeviceBinding {
  deviceId: string
  address?: string
  name: string
  updatedAt: number
  /** 旧存档可缺省，读取后按正面朝上处理。 */
  mountingMode?: SensorMountingMode
  /** 小程序确认型号后写入，旧版 APP 和待确认记录可缺省。 */
  productType?: SensorProductType
  protocol?: SensorProtocol
}

/** 设备绑定的存储接口，方便连接管理与存储实现解耦。 */
export interface IDeviceBindingRepository {
  load(): Promise<DeviceBinding | null>
  save(binding: DeviceBinding): Promise<void>
  clear(): Promise<void>
}

/** 通过注入的键值存储保存最后一个成功连接的设备。 */
export class LocalStorageDeviceBindingRepository implements IDeviceBindingRepository {
  constructor(private readonly store: IKeyValueStore) {}

  async load(): Promise<DeviceBinding | null> {
    const raw = await this.store.get(StorageKeys.lastDevice)
    if (!raw) return null
    try {
      const value: unknown = JSON.parse(raw)
      if (!isDeviceBinding(value)) return null
      const mountingMode = normalizeMountingMode(value.mountingMode)
      if (value.mountingMode !== undefined && value.mountingMode !== mountingMode) {
        console.warn('设备绑定的安装方向无效，已按正面朝上处理。')
      }
      return { ...value, mountingMode }
    } catch { return null }
  }

  async save(binding: DeviceBinding): Promise<void> {
    await this.store.set(StorageKeys.lastDevice, JSON.stringify({
      ...binding, mountingMode: normalizeMountingMode(binding.mountingMode),
    }))
  }

  async clear(): Promise<void> { await this.store.remove(StorageKeys.lastDevice) }
}

/** 按 ID、地址、唯一名称的顺序寻找本次扫描中的已绑定设备。 */
export function matchBoundDevice(binding: DeviceBinding, devices: SensorDevice[]): SensorDevice | null {
  const byId = devices.find((device) => device.id === binding.deviceId)
  if (byId) return byId
  if (binding.address) {
    const byAddress = devices.find((device) => device.address === binding.address)
    if (byAddress) return byAddress
  }
  const named = devices.filter((device) => device.name === binding.name)
  return named.length === 1 ? named[0] : null
}

/** 校验通用绑定字段，型号与安装模式由各平台仓储另行校验。 */
export function isDeviceBinding(value: unknown): value is DeviceBinding {
  if (!value || typeof value !== 'object') return false
  const binding = value as Partial<DeviceBinding>
  return typeof binding.deviceId === 'string'
    && typeof binding.name === 'string'
    && typeof binding.updatedAt === 'number'
    && (binding.address === undefined || typeof binding.address === 'string')
}
