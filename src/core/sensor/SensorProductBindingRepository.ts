import type { IKeyValueStore } from '../storage/IKeyValueStore'
import { StorageKeys } from '../storage/StorageKeys'
import { isDeviceBinding, type DeviceBinding, type IDeviceBindingRepository } from './DeviceBinding'
import type { SensorDevice } from './SensorDevice'
import { getMountingModeByProduct, isSensorProductType, SENSOR_PRODUCT_OPTIONS } from './SensorProductType'

interface BindingSet {
  activeDeviceId: string | null
  devices: DeviceBinding[]
}

/** 型号必须已确认且与内部数据一致，才能自动激活 BS-BT91。 */
export function isConfirmedProductBinding(binding: DeviceBinding | null): binding is DeviceBinding & { productType: NonNullable<DeviceBinding['productType']> } {
  return binding !== null && binding.protocol !== 'dongjing' && isSensorProductType(binding.productType)
    && binding.mountingMode === getMountingModeByProduct(binding.productType)
}

/** 本机精确 ID 优先，地址仅在候选中唯一时回退。 */
export function matchProductDevice(binding: DeviceBinding, devices: SensorDevice[]): SensorDevice | null {
  return devices.find(({ id }) => id === binding.deviceId)
    ?? uniqueByAddress(binding.address, devices, ({ address }) => address)
}

export class SensorProductBindingRepository implements IDeviceBindingRepository {
  private data: BindingSet = { activeDeviceId: null, devices: [] }

  constructor(private readonly store: IKeyValueStore) {}

  /** 保留旧键，且新集合存在后不再导入它，避免已忘记设备复活。 */
  async load(): Promise<DeviceBinding | null> {
    const raw = await this.store.get(StorageKeys.sensorDeviceBindings)
    if (raw !== null) {
      const value = JSON.parse(raw) as Partial<BindingSet> | null
      if (!value || !Array.isArray(value.devices) || !value.devices.every(isDeviceBinding)
        || !(value.activeDeviceId === null || typeof value.activeDeviceId === 'string')
        || new Set(value.devices.map(({ deviceId }) => deviceId)).size !== value.devices.length) {
        throw new Error('设备绑定存档无法读取，请重试。')
      }
      this.data = { activeDeviceId: value.activeDeviceId, devices: value.devices }
    } else {
      const legacy = await this.loadLegacy()
      if (!legacy) {
        this.data = { activeDeviceId: null, devices: [] }
        return null
      }
      const migrated = { activeDeviceId: legacy.deviceId, devices: [legacy] }
      await this.write(migrated)
      this.data = migrated
    }
    return this.data.devices.find(({ deviceId }) => deviceId === this.data.activeDeviceId) ?? null
  }

  find(device: SensorDevice): DeviceBinding | null {
    return this.data.devices.find(({ deviceId }) => deviceId === device.id)
      ?? uniqueByAddress(device.address, this.data.devices, ({ address }) => address)
  }

  /** 集合和激活 ID 同时提交。连接代次失效时恢复写入前的整份存档。 */
  async save(binding: DeviceBinding, previousId?: string, activate?: () => void): Promise<void> {
    const valid = binding.protocol === 'dongjing' ? binding.productType === undefined && binding.mountingMode === undefined
      : isConfirmedProductBinding(binding)
    if (!binding.deviceId.trim() || !valid) {
      throw new Error('设备身份或型号未确认，请重新选择。')
    }
    const current = this.data
    const devices = current.devices.filter(({ deviceId }) => deviceId !== binding.deviceId && deviceId !== previousId)
    const next = { activeDeviceId: binding.deviceId, devices: [...devices, binding] }
    await this.write(next)
    try { activate?.() }
    catch (error) {
      await this.write(current)
      throw error
    }
    this.data = next
  }

  /** 只删除当前设备，保留其余设备的型号。 */
  async clear(): Promise<void> {
    const next = { activeDeviceId: null, devices: this.data.devices.filter(({ deviceId }) => deviceId !== this.data.activeDeviceId) }
    await this.write(next)
    this.data = next
  }

  private write(data: BindingSet): Promise<void> {
    return this.store.set(StorageKeys.sensorDeviceBindings, JSON.stringify(data))
  }

  private async loadLegacy(): Promise<DeviceBinding | null> {
    const raw = await this.store.get(StorageKeys.lastDevice)
    if (!raw) return null
    let value: unknown
    try { value = JSON.parse(raw) } catch { return null }
    if (!isDeviceBinding(value) || !value.deviceId.trim()) return null
    const { deviceId, address, name, updatedAt, mountingMode } = value
    const productType = SENSOR_PRODUCT_OPTIONS.find((product) => getMountingModeByProduct(product.productType) === mountingMode)?.productType
    // 旧值缺失、非法或和已有型号冲突时，保留身份供重新确认。
    const identity = { deviceId, address, name, updatedAt }
    if (!productType || (value.productType !== undefined && value.productType !== productType)) return identity
    return { ...identity, productType, mountingMode }
  }
}

/** 地址缺失或碰撞时不靠广播名称补足身份。 */
function uniqueByAddress<T>(address: string | undefined, candidates: T[], readAddress: (candidate: T) => string | undefined): T | null {
  const key = address?.trim().toLowerCase()
  if (!key) return null
  const matches = candidates.filter((candidate) => readAddress(candidate)?.trim().toLowerCase() === key)
  return matches.length === 1 ? matches[0] : null
}
