import { describe, expect, it, vi } from 'vitest'
import { MiniDeviceCoordinator } from '../apps/wechat-mini/src/app/MiniDeviceCoordinator'
import { MiniOperationSafety } from '../apps/wechat-mini/src/app/MiniOperationSafety'
import { MiniReconnectPolicy, RECONNECT_POLICY_KEY } from '../apps/wechat-mini/src/app/MiniReconnectPolicy'
import type { DeviceBinding } from '../src/core/sensor/DeviceBinding'
import { SensorConnectionManager, type SensorConnectionPort } from '../src/core/sensor/SensorConnectionManager'
import type { SensorConnectionState, SensorDevice } from '../src/core/sensor/SensorDevice'
import type { SensorMountingMode } from '../src/core/sensor/SensorMountingMode'
import { getMountingModeByProduct, type SensorProductType, type SensorProtocol } from '../src/core/sensor/SensorProductType'
import { isConfirmedProductBinding, matchProductDevice, SensorProductBindingRepository } from '../src/core/sensor/SensorProductBindingRepository'
import { StorageKeys } from '../src/core/storage/StorageKeys'

const wobble = 'wudeng-wrist-trainer'
const fingerboard = 'fingerboard-wrist-trainer'
const first = { id: 'first', address: 'AA:BB:CC:00:00:01', name: 'BS-BT91' }
const second = { id: 'second', address: 'AA:BB:CC:00:00:02', name: first.name }
const legacy = { deviceId: first.id, address: first.address, name: first.name, updatedAt: 1 }
const bindingKey = StorageKeys.sensorDeviceBindings

/** 用内存存储模拟微信，测试可暂停或拒绝某次绑定保存。 */
function memoryStore() {
  const values = new Map<string, string>()
  const store = {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => { values.set(key, value) }),
    remove: vi.fn(async (key: string) => { values.delete(key) }),
  }
  const read = () => JSON.parse(values.get(bindingKey) ?? 'null') as { activeDeviceId: string | null; devices: DeviceBinding[] } | null
  return { store, values, read }
}

function confirmed(device: SensorDevice, productType: SensorProductType): DeviceBinding {
  return { deviceId: device.id, address: device.address, name: device.name, updatedAt: 2,
    protocol: 'bs-bt91', productType, mountingMode: getMountingModeByProduct(productType) }
}

describe('按传感器保存产品型号', () => {
  it('型号映射唯一，未知值不兜底', () => {
    expect(getMountingModeByProduct(wobble)).toBe('front-up')
    expect(getMountingModeByProduct(fingerboard)).toBe('back-up')
    expect(() => getMountingModeByProduct('unknown' as SensorProductType)).toThrow('请选择有效')
  })

  it('跨重启保留两台绑定、精确 ID 优先、地址只在唯一时回退且不按同名匹配', async () => {
    const { store } = memoryStore()
    const repository = new SensorProductBindingRepository(store)
    await repository.save(confirmed(first, wobble))
    await repository.save(confirmed(second, fingerboard))
    const restarted = new SensorProductBindingRepository(store)
    await expect(restarted.load()).resolves.toMatchObject({ deviceId: second.id, productType: fingerboard })
    expect(restarted.find({ ...second, address: first.address })?.productType).toBe(fingerboard)
    expect(restarted.find({ ...first, id: 'renewed', address: first.address.toLowerCase() })?.productType).toBe(wobble)
    expect(restarted.find({ id: 'unknown', name: first.name })).toBeNull()
    await restarted.save(confirmed({ ...first, id: 'renewed' }, fingerboard), first.id)
    expect(restarted.find({ id: first.id, name: first.name })).toBeNull()
    expect(restarted.find(second)?.productType).toBe(fingerboard)
    await restarted.clear()
    await expect(new SensorProductBindingRepository(store).load()).resolves.toBeNull()
    expect(restarted.find(second)?.productType).toBe(fingerboard)
    await restarted.save(confirmed({ ...first, address: second.address }, wobble))
    expect(restarted.find({ ...second, id: 'ambiguous' })).toBeNull()
    expect(matchProductDevice(confirmed(first, wobble), [{ ...first, id: 'x' }, { ...first, id: 'y' }])).toBeNull()
  })

  it.each([
    [{ mountingMode: 'front-up' }, wobble],
    [{ mountingMode: 'back-up' }, fingerboard],
    [{}, undefined],
    [{ mountingMode: 'invalid' }, undefined],
    [{ mountingMode: 'front-up', productType: fingerboard }, undefined],
  ])('迁移旧数据 %j，保留原键并支持重试及重复启动', async (fields, expected) => {
    const { store, values } = memoryStore()
    const old = JSON.stringify({ ...legacy, ...fields })
    values.set(StorageKeys.lastDevice, old)
    store.set.mockRejectedValueOnce(new Error('空间不足'))
    await expect(new SensorProductBindingRepository(store).load()).rejects.toThrow('空间不足')
    expect(values.get(StorageKeys.lastDevice)).toBe(old)
    const restarted = new SensorProductBindingRepository(store)
    expect((await restarted.load())?.productType).toBe(expected)
    expect((await restarted.load())?.productType).toBe(expected)
    expect(store.set).toHaveBeenCalledTimes(2)
    await restarted.clear()
    await expect(new SensorProductBindingRepository(store).load()).resolves.toBeNull()
    expect(values.get(StorageKeys.lastDevice)).toBe(old)
  })

  it('未知型号和安装模式冲突不会激活或保存', async () => {
    const { store, values } = memoryStore()
    const broken = { ...confirmed(first, wobble), mountingMode: 'back-up' as const }
    values.set(bindingKey, JSON.stringify({ activeDeviceId: first.id, devices: [broken] }))
    const repository = new SensorProductBindingRepository(store)
    expect(isConfirmedProductBinding(await repository.load())).toBe(false)
    await expect(repository.save(broken)).rejects.toThrow('未确认')
    expect(isConfirmedProductBinding({ ...broken, productType: 'unknown' as SensorProductType })).toBe(false)
  })
})

/** 真实协调器与仓储，BLE 模拟只负责状态和当前连接的激活回执。 */
function setup(storage = memoryStore(), protocol: SensorProtocol = 'bs-bt91') {
  const repository = new SensorProductBindingRepository(storage.store)
  const route = 'pages/device/index'
  const safety = new MiniOperationSafety(() => route)
  safety.show(Symbol(route), route)
  let sensorListener: Parameters<SensorConnectionPort['onSnapshot']>[0] | undefined
  let generation = 0
  const emit = (state: SensorConnectionState) => {
    sensorListener?.({ state })
    coordinator.observeSensor(state, false)
  }
  const sensor: SensorConnectionPort = {
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => { generation += 1; emit('disconnected') }),
    scan: vi.fn(async () => [first, second]),
    onSnapshot: (listener) => {
      sensorListener = listener
      listener({ state: 'idle' })
      return () => { sensorListener = undefined }
    },
    resetCalibration: vi.fn(),
  }
  const activate = vi.fn<(mode?: SensorMountingMode) => void>()
  const connectPending = vi.fn(async (_id: string) => {
    const current = ++generation
    emit('configuring')
    return { protocol, activate: (mode?: SensorMountingMode) => {
      if (current !== generation) throw new Error('BLE 连接已过期')
      activate(mode)
      emit('connected')
    } }
  })
  const manager: SensorConnectionManager = new SensorConnectionManager(sensor, repository, async () => {},
    undefined, () => coordinator.onDrop(), { repository, connectPending,
      chooseProduct: (): Promise<SensorProductType> => coordinator.chooseProduct() })
  const coordinator: MiniDeviceCoordinator = new MiniDeviceCoordinator({
    manager, safety, policy: new MiniReconnectPolicy(storage.store), initialize: () => manager.initialize(),
    scan: sensor.scan, suspendTransport: async () => {}, permissionError: () => null,
    startCalibration: vi.fn(), resetCalibration: sensor.resetCalibration,
  })
  const owner = Symbol(route)
  const idle = () => vi.waitFor(() => expect(coordinator.getSnapshot().action).toBe('idle'))
  async function start() {
    safety.setForeground(true)
    coordinator.show()
    await coordinator.initialize()
    await idle()
  }
  const waitForChoice = () => vi.waitFor(() => expect(coordinator.getSnapshot().productChoice?.owner).toBe(owner))
  const drop = () => { generation += 1; emit('disconnected') }
  return { storage, manager, coordinator, owner, sensor, connectPending, activate, start, idle, waitForChoice, drop }
}

describe('小程序二阶段连接', () => {
  it('两台同名设备分别选择一次，后续交替连接、重启、主动重连自动恢复', async () => {
    const env = setup()
    await env.start()
    const chooseFirst = env.coordinator.select(first, env.owner)
    await env.waitForChoice()
    expect(env.connectPending).toHaveBeenCalledExactlyOnceWith(first.id)
    expect(env.storage.read()).toBeNull()
    expect(env.activate).not.toHaveBeenCalled()
    expect(() => env.coordinator.startCalibration()).toThrow()
    env.coordinator.completeProductSelection(wobble, Symbol('别的页面'))
    env.coordinator.completeProductSelection(fingerboard, env.owner)
    env.coordinator.completeProductSelection(wobble, env.owner)
    await chooseFirst
    expect(env.storage.read()?.devices[0]).toMatchObject({ productType: fingerboard, mountingMode: 'back-up' })

    const chooseSecond = env.coordinator.select(second, env.owner)
    await env.waitForChoice()
    expect(env.storage.read()?.activeDeviceId).toBe(first.id)
    env.coordinator.completeProductSelection(wobble, env.owner)
    await chooseSecond
    await env.coordinator.select(first, env.owner)
    expect(env.activate.mock.calls).toEqual([['back-up'], ['front-up'], ['back-up']])
    expect(env.coordinator.getSnapshot().productChoice).toBeNull()
    expect(env.storage.read()?.devices).toHaveLength(2)

    const restarted = setup(env.storage)
    await restarted.start()
    expect(restarted.activate).toHaveBeenCalledExactlyOnceWith('back-up')
    await restarted.coordinator.reconnect()
    expect(restarted.activate).toHaveBeenCalledTimes(2)
    await restarted.coordinator.disconnect()
    expect(restarted.connectPending).toHaveBeenCalledTimes(2)
    await restarted.coordinator.forget()
    expect(env.storage.read()).toMatchObject({ activeDeviceId: null, devices: [expect.objectContaining({ deviceId: second.id })] })
  })

  it('取消型号选择可重新扫描，掉线和保存失败均没有半成品绑定', async () => {
    const env = setup()
    await env.start()
    const pending = expect(env.coordinator.select(first, env.owner)).rejects.toThrow('已取消')
    await env.waitForChoice()
    env.coordinator.cancelSelection(env.owner)
    await pending
    await env.idle()
    await expect(env.coordinator.scan()).resolves.toHaveLength(2)
    expect(env.activate).not.toHaveBeenCalled()
    expect(env.storage.read()).toBeNull()

    const dropped = expect(env.coordinator.select(first, env.owner)).rejects.toThrow('连接已中断')
    await env.waitForChoice()
    env.drop()
    await dropped
    expect(env.storage.read()).toBeNull()

    const failure = expect(env.coordinator.select(first, env.owner)).rejects.toThrow('存储失败')
    await env.waitForChoice()
    env.storage.store.set.mockRejectedValueOnce(new Error('存储失败'))
    env.coordinator.completeProductSelection(fingerboard, env.owner)
    await failure
    expect(env.activate).not.toHaveBeenCalled()
    expect(() => env.coordinator.startCalibration()).toThrow()
    expect(env.storage.read()).toBeNull()
  })

  it('切后台取消正在写入的绑定，写入返回后恢复原集合', async () => {
    const env = setup()
    await env.start()
    let finishWrite!: () => void
    env.storage.store.set.mockImplementationOnce((key, value) => new Promise<void>((resolve) => {
      finishWrite = () => { env.storage.values.set(key, value); resolve() }
    }))
    const aborted = expect(env.coordinator.select(first, env.owner)).rejects.toThrow('已取消')
    await env.waitForChoice()
    env.coordinator.completeProductSelection(fingerboard, env.owner)
    await vi.waitFor(() => expect(finishWrite).toBeTypeOf('function'))
    env.coordinator.hide()
    finishWrite()
    await aborted
    await env.idle()
    expect(env.storage.read()).toEqual({ activeDeviceId: null, devices: [] })
    expect(env.activate).not.toHaveBeenCalled()
  })

  it('异常换机保留原型号，显式重新绑定才改型号', async () => {
    const storage = memoryStore()
    await new SensorProductBindingRepository(storage.store).save(confirmed(first, wobble))
    const env = setup(storage)
    await env.start()
    env.connectPending.mockRejectedValueOnce(new Error('换机失败'))
    await expect(env.coordinator.select(second, env.owner)).rejects.toThrow('换机失败')
    expect(storage.read()?.activeDeviceId).toBe(first.id)
    expect(env.activate).toHaveBeenLastCalledWith('front-up')
    const rebind = env.coordinator.rebindProduct(env.owner)
    await env.waitForChoice()
    expect(storage.read()?.devices[0].productType).toBe(wobble)
    env.coordinator.completeProductSelection(fingerboard, env.owner)
    await rebind
    expect(env.activate).toHaveBeenLastCalledWith('back-up')
    expect(storage.read()?.devices[0].productType).toBe(fingerboard)
  })

  it('旧记录没有有效型号时等手动确认，稳定地址变化可恢复并更新偏好', async () => {
    const storage = memoryStore()
    storage.values.set(StorageKeys.lastDevice, JSON.stringify(legacy))
    const env = setup(storage)
    await env.start()
    expect(env.manager.getSnapshot().message).toContain('确认型号')
    expect(env.activate).not.toHaveBeenCalled()
    const reconnect = env.coordinator.reconnect(undefined, env.owner)
    await env.waitForChoice()
    env.coordinator.completeProductSelection(wobble, env.owner)
    await reconnect
    const restarted = setup(storage)
    vi.mocked(restarted.sensor.scan).mockResolvedValue([{ ...first, id: 'updated' }])
    await restarted.start()
    expect(restarted.activate).toHaveBeenCalledExactlyOnceWith('front-up')
    expect(storage.read()?.activeDeviceId).toBe('updated')
    expect(JSON.parse(storage.values.get(RECONNECT_POLICY_KEY) ?? '{}').deviceId).toBe('updated')
  })

  it('重连补绑保存失败后结束此次流程，避免自动再次询问', async () => {
    const storage = memoryStore()
    storage.values.set(StorageKeys.lastDevice, JSON.stringify(legacy))
    const env = setup(storage)
    await env.start()
    const reconnect = expect(env.coordinator.reconnect(undefined, env.owner)).rejects.toThrow('存储不可用')
    await env.waitForChoice()
    storage.store.set.mockRejectedValueOnce(new Error('存储不可用'))
    env.coordinator.completeProductSelection(wobble, env.owner)
    await reconnect
    expect(env.connectPending).toHaveBeenCalledTimes(2)
    expect(env.coordinator.getSnapshot().productChoice).toBeNull()
    expect(env.activate).not.toHaveBeenCalled()
  })

  it('DongJing 按实际透传协议连接，无需选择 BS-BT91 型号', async () => {
    const storage = memoryStore()
    // 旧透传连接曾写入缺省方向，真实协议识别后应清除迁移出的型号。
    storage.values.set(StorageKeys.lastDevice, JSON.stringify({ ...legacy, mountingMode: 'front-up' }))
    const env = setup(storage, 'dongjing')
    await env.start()
    expect(env.coordinator.getSnapshot().productChoice).toBeNull()
    expect(env.activate).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(env.storage.read()?.devices[0]).toMatchObject({ protocol: 'dongjing' })
    expect(env.storage.read()?.devices[0].productType).toBeUndefined()
  })
})
