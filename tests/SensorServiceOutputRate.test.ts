import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ISensorTransport } from '../src/core/sensor/ISensorTransport'
import type { SensorConnectionState, SensorDataPacket, SensorDevice } from '../src/core/sensor/SensorDevice'
import type { SensorOrientationStream } from '../src/core/sensor/SensorOrientationStream'
import { SensorService, type SensorRuntimeSnapshot } from '../src/core/sensor/SensorService'

class ConfigTransport implements ISensorTransport {
  writes: Uint8Array[] = []
  rateResponses: Array<number | null> = []
  // 针对 ORIENT 可以模拟有效回包、旧固件无响应或切换透传设备。
  orientResponse: number | null = null
  orientationStream?: SensorOrientationStream
  disconnectCount = 0
  failCommandByte: number | null = null
  connectError: Error | null = null
  private dataCallbacks = new Set<(packet: SensorDataPacket) => void>()
  private stateCallbacks = new Set<(state: SensorConnectionState) => void>()

  async scan(): Promise<SensorDevice[]> { return [] }
  getOrientationStream() { return this.orientationStream }
  async connect(): Promise<void> {
    if (this.connectError) throw this.connectError
    this.emitState('connecting')
    this.emitState('connected')
  }
  async disconnect(): Promise<void> {
    this.disconnectCount += 1
    this.emitState('disconnected')
  }
  async write(data: Uint8Array): Promise<void> {
    if (this.failCommandByte === data[2]) throw new Error('write failed')
    this.writes.push(Uint8Array.from(data))
    if (data[2] !== 0x27) return
    const register = data[3]
    const response = register === 0x03 ? this.rateResponses.shift() : register === 0x23 ? this.orientResponse : null
    if (response !== undefined && response !== null) this.emitRegister(register, response)
  }
  onData(callback: (packet: SensorDataPacket) => void): () => void {
    this.dataCallbacks.add(callback)
    return () => this.dataCallbacks.delete(callback)
  }
  onStateChanged(callback: (state: SensorConnectionState) => void): () => void {
    this.stateCallbacks.add(callback)
    return () => this.stateCallbacks.delete(callback)
  }
  async dispose(): Promise<void> {}

  emitState(state: SensorConnectionState): void {
    for (const callback of this.stateCallbacks) callback(state)
  }
  emitRegister(registerAddress: number, value: number, timestamp = 100): void {
    this.emitData(registerFrame(registerAddress, value), timestamp)
  }
  emitData(data: Uint8Array, timestamp: number): void {
    for (const callback of this.dataCallbacks) callback({ data, timestamp })
  }
}

const READ_RATE = Uint8Array.from([0xff, 0xaa, 0x27, 0x03, 0x00])
const READ_ORIENT = Uint8Array.from([0xff, 0xaa, 0x27, 0x23, 0x00])
const READ_BATTERY = Uint8Array.from([0xff, 0xaa, 0x27, 0x64, 0x00])
const UNLOCK = Uint8Array.from([0xff, 0xaa, 0x69, 0x88, 0xb5])
const SET_50_HZ = Uint8Array.from([0xff, 0xaa, 0x03, 0x08, 0x00])
const SAVE = Uint8Array.from([0xff, 0xaa, 0x00, 0x00, 0x00])

afterEach(() => vi.useRealTimers())

describe('SensorService 50Hz initialization', () => {
  it('已是 50Hz 时只读取 RATE，验证后才连接并开始读取电量', async () => {
    const transport = new ConfigTransport()
    transport.rateResponses = [0x08]
    const states: SensorConnectionState[] = []
    const service = new SensorService(transport)
    service.onSnapshot((snapshot) => states.push(snapshot.state))

    await service.connect('device')

    expect(transport.writes).toEqual([READ_RATE, READ_BATTERY])
    expect(states).toContain('configuring')
    expect(serviceSnapshot(service).state).toBe('connected')
    await service.disconnect()
  })

  it('非 50Hz 时按解锁、设置、保存、复核的固定顺序执行', async () => {
    const transport = new ConfigTransport()
    transport.rateResponses = [0x05, 0x08]
    const delays: number[] = []
    const service = new SensorService(transport, async (milliseconds) => { delays.push(milliseconds) })

    await service.connect('device')

    expect(delays).toEqual([200, 200, 300])
    expect(transport.writes).toEqual([READ_RATE, UNLOCK, SET_50_HZ, SAVE, READ_RATE, READ_BATTERY])
    expect(serviceSnapshot(service).state).toBe('connected')
    await service.disconnect()
  })

  it('复核仍不是 50Hz 时断开并返回统一初始化错误', async () => {
    const transport = new ConfigTransport()
    transport.rateResponses = [0x05, 0x05]
    const service = new SensorService(transport, async () => {})

    await expect(service.connect('device')).rejects.toThrow('设备初始化失败，请重试或重新连接。')

    expect(transport.disconnectCount).toBe(1)
    expect(transport.writes).toEqual([READ_RATE, UNLOCK, SET_50_HZ, SAVE, READ_RATE])
    expect(serviceSnapshot(service).state).toBe('disconnected')
  })

  it('RATE 读取超时后清理等待器并断开设备', async () => {
    vi.useFakeTimers()
    const transport = new ConfigTransport()
    transport.rateResponses = [null]
    const service = new SensorService(transport)
    const task = service.connect('device')
    const rejection = expect(task).rejects.toThrow('设备初始化失败，请重试或重新连接。')

    await vi.advanceTimersByTimeAsync(1000)
    await rejection

    expect(transport.disconnectCount).toBe(1)
    expect(serviceSnapshot(service).state).toBe('disconnected')
  })

  it('配置中主动断开会取消旧任务，恢复延时后也不会发布 connected', async () => {
    const transport = new ConfigTransport()
    transport.rateResponses = [0x05]
    const delayGate: { release: (() => void) | null } = { release: null }
    const service = new SensorService(transport, async () => new Promise<void>((resolve) => { delayGate.release = resolve }))
    const task = service.connect('device')
    await flushAsyncWork()

    expect(serviceSnapshot(service).state).toBe('configuring')
    expect(transport.writes).toEqual([READ_RATE, UNLOCK])
    await service.disconnect()
    delayGate.release?.()

    await expect(task).rejects.toThrow('设备连接初始化已取消。')
    expect(serviceSnapshot(service).state).toBe('disconnected')
    expect(transport.writes).toEqual([READ_RATE, UNLOCK])
  })

  it('配置期间不启动电量轮询，并在成功时清空旧实时帧率样本', async () => {
    const transport = new ConfigTransport()
    transport.rateResponses = [null]
    const service = new SensorService(transport)
    const task = service.connect('device')
    await flushAsyncWork()

    transport.emitData(realtimeFrame(), 200)
    transport.emitRegister(0x64, 80, 210)
    expect(serviceSnapshot(service)).toMatchObject({ state: 'configuring', rateHz: 1 })
    expect(transport.writes).toEqual([READ_RATE])

    transport.emitRegister(0x03, 0x08, 220)
    await task

    expect(serviceSnapshot(service)).toMatchObject({ state: 'connected', rateHz: 0 })
    expect(transport.writes).toEqual([READ_RATE, READ_BATTERY])
    await service.disconnect()
  })

  it('配置命令写入失败时不会进入 connected', async () => {
    const transport = new ConfigTransport()
    transport.rateResponses = [0x05]
    transport.failCommandByte = 0x69
    const service = new SensorService(transport, async () => {})

    await expect(service.connect('device')).rejects.toThrow('设备初始化失败，请重试或重新连接。')
    expect(serviceSnapshot(service).state).toBe('disconnected')
    expect(transport.disconnectCount).toBe(1)
  })

  it('BLE 通道尚未建立时保留 Transport 原始连接错误', async () => {
    const transport = new ConfigTransport()
    const connectError = new Error('蓝牙权限被拒绝')
    transport.connectError = connectError
    const service = new SensorService(transport)

    await expect(service.connect('device')).rejects.toBe(connectError)
    expect(serviceSnapshot(service).state).toBe('error')
    expect(transport.disconnectCount).toBe(0)
  })
})

describe('小程序 BS-BT91 安装方向', () => {
  it.each([['front-up', 12], ['back-up', 168]] as const)('待激活时拒绝校准，%s 只处理激活后的新帧', async (mode, roll) => {
    const transport = new ConfigTransport()
    transport.rateResponses = [0x08]
    transport.orientResponse = 0
    const service = new SensorService(transport, undefined, true)
    const process = vi.spyOn(service.motion, 'process')
    const pending = await service.connectPending('device')
    transport.emitData(realtimeFrame(70, 20, -90), 100)
    const partial = realtimeFrame(90, 0, 0)
    transport.emitData(partial.subarray(0, 8), 105)
    expect(pending.protocol).toBe('bs-bt91')
    expect(serviceSnapshot(service)).toMatchObject({
      state: 'configuring', frame: null, rawBsBt91Frame: { timestamp: 100 },
      gameInput: { connected: false, calibrated: false },
    })
    expect(process).not.toHaveBeenCalled()
    expect(() => service.startCalibration()).toThrow('确认')
    expect(() => pending.activate()).toThrow('确认')
    expect(transport.writes).toEqual([READ_RATE, READ_ORIENT])
    pending.activate(mode)
    transport.emitData(partial.subarray(8), 110)
    expect(serviceSnapshot(service).frame).toBeNull()
    expect(process).not.toHaveBeenCalled()
    transport.emitData(realtimeFrame(roll, 0, -180), 120)
    expect(serviceSnapshot(service).frame?.angleX).toBeCloseTo(12, 2)
    expect(serviceSnapshot(service).bsBt91Mounting?.mode).toBe(mode)
    expect(process).toHaveBeenCalledTimes(1)
    await service.disconnect()
  })

  it('结束待确认连接后，新连接不能使用旧激活回执', async () => {
    const transport = new ConfigTransport()
    transport.rateResponses = [0x08, 0x08]
    transport.orientResponse = 0
    const service = new SensorService(transport, undefined, true)
    const old = await service.connectPending('old')
    await service.disconnect()
    const current = await service.connectPending('current')
    expect(() => old.activate('back-up')).toThrow('已取消')
    expect(serviceSnapshot(service)).toMatchObject({ state: 'configuring', frame: null })
    current.activate('front-up')
    expect(serviceSnapshot(service).bsBt91Mounting?.mode).toBe('front-up')
    await service.disconnect()
  })

  it('两种物理安装的四方向和四象限在中心校准后产生相同的 ROM 与游戏输入', async () => {
    const front = new ConfigTransport()
    const back = new ConfigTransport()
    front.rateResponses = [0x08]
    back.rateResponses = [0x08]
    front.orientResponse = back.orientResponse = 0
    const frontService = new SensorService(front, undefined, true)
    const backService = new SensorService(back, undefined, true)
    try {
      await frontService.connect('front', 'front-up')
      await backService.connect('back', 'back-up')
      expect(back.writes).toEqual([READ_RATE, READ_ORIENT, READ_BATTERY])
      expect(serviceSnapshot(backService).bsBt91Mounting).toEqual({ mode: 'back-up', orient: 0 })
      frontService.startCalibration()
      backService.startCalibration()
      // 同一个水平基准，背面上对应原始滚转和航向均在 ±180° 边界。
      for (let at = 1000; at <= 2000; at += 200) {
        front.emitData(realtimeFrame(), at)
        back.emitData(realtimeFrame(-180, 0, -180), at)
      }
      const moves = [[20, 0], [-20, 0], [0, 20], [0, -20], [20, 20], [20, -20], [-20, 20], [-20, -20]]
      for (const [roll, pitch] of moves) {
        const rawRoll = roll > 0 ? 180 - roll : -180 - roll
        front.emitData(realtimeFrame(roll, pitch, 0), 2020)
        back.emitData(realtimeFrame(rawRoll, -pitch, -180), 2020)
        const frontSnapshot = serviceSnapshot(frontService), backSnapshot = serviceSnapshot(backService)
        const frontMotion = frontService.motion.getRelativeMotion(frontSnapshot.frame!)
        const backMotion = backService.motion.getRelativeMotion(backSnapshot.frame!)
        expect(backSnapshot.gameInput.calibrated).toBe(true)
        expect(backSnapshot.gameInput.x).toBeCloseTo(frontSnapshot.gameInput.x, 5)
        expect(backSnapshot.gameInput.y).toBeCloseTo(frontSnapshot.gameInput.y, 5)
        expect(backMotion.horizontalDeg).toBeCloseTo(frontMotion.horizontalDeg, 5)
        expect(backMotion.verticalDeg).toBeCloseTo(frontMotion.verticalDeg, 5)
        expect(backSnapshot.rawBsBt91Frame?.angleX).toBeCloseTo(rawRoll, 2)
      }
    } finally {
      await frontService.disconnect()
      await backService.disconnect()
    }
  })

  it.each([0x01, null])('ORIENT 为 %s 时只报告诊断并保留连接', async (orient) => {
    vi.useFakeTimers()
    const transport = new ConfigTransport()
    transport.rateResponses = [0x08]
    transport.orientResponse = orient
    const service = new SensorService(transport, undefined, true)
    const task = service.connect('device', 'back-up')
    await vi.advanceTimersByTimeAsync(1000)
    await expect(task).resolves.toBe('back-up')
    expect(transport.writes).toEqual([READ_RATE, READ_ORIENT, READ_BATTERY])
    expect(serviceSnapshot(service)).toMatchObject({ state: 'connected', bsBt91Mounting: { mode: 'back-up', orient } })
    await service.disconnect()
  })

  it('配置期间主动断开，迟到的 ORIENT 回包不会恢复旧状态', async () => {
    const transport = new ConfigTransport()
    transport.rateResponses = [0x08]
    const service = new SensorService(transport, undefined, true)
    const cancelled = expect(service.connect('device', 'back-up')).rejects.toThrow('设备连接初始化已取消')
    await flushAsyncWork()
    expect(transport.writes).toContainEqual(READ_ORIENT)
    await service.disconnect()
    transport.emitRegister(0x23, 0)
    await cancelled
    expect(serviceSnapshot(service).bsBt91Mounting).toBeUndefined()
  })

  it('DongJing 透传沿用自己的姿态协议，不读取 BS-BT91 寄存器', async () => {
    const transport = new ConfigTransport()
    transport.orientationStream = {
      protocol: 'dongjing',
      initialize: async () => {},
      push: () => [],
      reset: () => {},
    }
    const service = new SensorService(transport, undefined, true)
    await expect(service.connect('dongjing', 'back-up')).resolves.toBe('front-up')
    expect(serviceSnapshot(service).orientationProtocol).toBe('dongjing')
    expect(serviceSnapshot(service).bsBt91Mounting).toBeUndefined()
    expect(transport.writes).toEqual([])
    await service.disconnect()
  })
})

function registerFrame(registerAddress: number, value: number): Uint8Array {
  const bytes = new Uint8Array(20)
  const view = new DataView(bytes.buffer)
  bytes[0] = 0x55
  bytes[1] = 0x71
  view.setUint16(2, registerAddress, true)
  view.setUint16(4, value, true)
  return bytes
}

function realtimeFrame(roll = 0, pitch = 0, yaw = 0): Uint8Array {
  const bytes = new Uint8Array(20)
  bytes[0] = 0x55
  bytes[1] = 0x61
  // 复用真实 0x61 缩放，集成测试从原始字节进入校准和 ROM。
  const view = new DataView(bytes.buffer)
  for (const [index, value] of [roll, pitch, yaw].entries()) {
    view.setInt16(14 + index * 2, Math.round(value * 32768 / 180), true)
  }
  return bytes
}

async function flushAsyncWork(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

/** 仅通过公开订阅读取状态，避免测试依赖 SensorService 的私有实现。 */
function serviceSnapshot(service: SensorService): SensorRuntimeSnapshot {
  let latest: SensorRuntimeSnapshot | null = null
  const unsubscribe = service.onSnapshot((snapshot) => { latest = snapshot })
  unsubscribe()
  if (!latest) throw new Error('未获得 Sensor Snapshot')
  return latest
}
