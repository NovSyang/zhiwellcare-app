import { describe, expect, it, vi } from 'vitest'
import { LocalStorageDeviceBindingRepository, matchBoundDevice, type DeviceBinding } from '../src/core/sensor/DeviceBinding'
import type { SensorDevice } from '../src/core/sensor/SensorDevice'
import { StorageKeys } from '../src/core/storage/StorageKeys'

const binding: DeviceBinding = { deviceId: 'old-id', address: 'AA:BB', name: 'BS-BT91', updatedAt: 1 }

describe('DeviceBinding', () => {
  it('按 ID、地址和唯一名称依次匹配设备', () => {
    const devices: SensorDevice[] = [
      { id: 'old-id', address: 'CC:DD', name: 'other' },
      { id: 'new-id', address: 'AA:BB', name: 'BS-BT91' },
    ]
    expect(matchBoundDevice(binding, devices)?.id).toBe('old-id')
    expect(matchBoundDevice(binding, [devices[1]])?.id).toBe('new-id')
    expect(matchBoundDevice({ ...binding, address: undefined }, [{ id: 'name-id', name: 'BS-BT91' }])?.id).toBe('name-id')
  })

  it('多个同名设备时不自动选择', () => {
    expect(matchBoundDevice({ ...binding, address: undefined }, [
      { id: 'one', name: 'BS-BT91' }, { id: 'two', name: 'BS-BT91' },
    ])).toBeNull()
  })
})

const legacy = { deviceId: 'existing', name: 'BS-BT91', updatedAt: 1 }

/** 用单个内存键值模拟实际仓储的旧记录和写入结果。 */
function repositoryWith(value: unknown) {
  const store = {
    get: vi.fn(async () => JSON.stringify(value)),
    set: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  }
  return { store, repository: new LocalStorageDeviceBindingRepository(store) }
}

describe('设备安装方向存储', () => {
  it('旧绑定仍有效，保存时补齐默认方向', async () => {
    const { store, repository } = repositoryWith(legacy)
    await expect(repository.load()).resolves.toEqual({ ...legacy, mountingMode: 'front-up' })
    await repository.save(legacy)
    expect(store.set).toHaveBeenCalledWith(StorageKeys.lastDevice, JSON.stringify({ ...legacy, mountingMode: 'front-up' }))
  })

  it('保留背面朝上并在忘记设备时移除整个绑定', async () => {
    const binding = { ...legacy, mountingMode: 'back-up' }
    const { store, repository } = repositoryWith(binding)
    await expect(repository.load()).resolves.toEqual(binding)
    await repository.clear()
    expect(store.remove).toHaveBeenCalledWith(StorageKeys.lastDevice)
  })

  it('非法方向回退至正面朝上并记录诊断', async () => {
    const { repository } = repositoryWith({ ...legacy, mountingMode: 1 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(repository.load()).resolves.toEqual({ ...legacy, mountingMode: 'front-up' })
      expect(warn).toHaveBeenCalledOnce()
    } finally { warn.mockRestore() }
  })
})
