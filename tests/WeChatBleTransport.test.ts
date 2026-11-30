import { afterEach, describe, expect, it, vi } from 'vitest'
import { WeChatBleTransport, type WeChatBleApi } from '../apps/wechat-mini/src/platform/ble/WeChatBleTransport'
import type { DongJingBleOptions } from '../apps/wechat-mini/src/platform/ble/WeChatBleProfiles'
import { BS_BT91, BS_BT91_REGISTER, BS_BT91_OUTPUT_RATE, SensorService, type SensorRuntimeSnapshot } from '../src/core/shared'

/** 模拟微信桥接层，保留事件订阅器，测试断线和旧回调。 */
function fixture(dongJingOptions?: DongJingBleOptions) {
  const ok = { errMsg: 'ok', errCode: 0 }
  const api = {
    openBluetoothAdapter: vi.fn(async () => ok),
    closeBluetoothAdapter: vi.fn(async () => ok),
    getBluetoothAdapterState: vi.fn(async () => ({ ...ok, available: true, discovering: false })),
    startBluetoothDevicesDiscovery: vi.fn(async () => ok),
    stopBluetoothDevicesDiscovery: vi.fn(async () => ok),
    onBluetoothDeviceFound: vi.fn<WeChatBleApi['onBluetoothDeviceFound']>(),
    offBluetoothDeviceFound: vi.fn<WeChatBleApi['offBluetoothDeviceFound']>(),
    onBluetoothAdapterStateChange: vi.fn<WeChatBleApi['onBluetoothAdapterStateChange']>(),
    offBluetoothAdapterStateChange: vi.fn<WeChatBleApi['offBluetoothAdapterStateChange']>(),
    createBLEConnection: vi.fn(async () => ok),
    closeBLEConnection: vi.fn(async () => ok),
    getBLEDeviceServices: vi.fn(async () => ({ ...ok, services: [{ uuid: 'FFE5', isPrimary: true }] })),
    getBLEDeviceCharacteristics: vi.fn(async () => ({
      ...ok,
      characteristics: [
        { uuid: 'FFE4', properties: properties({ notify: true }) },
        { uuid: 'FFE9', properties: properties({ writeNoResponse: true }) },
      ],
    })),
    notifyBLECharacteristicValueChange: vi.fn<WeChatBleApi['notifyBLECharacteristicValueChange']>().mockResolvedValue(ok),
    onBLEConnectionStateChange: vi.fn<WeChatBleApi['onBLEConnectionStateChange']>(),
    offBLEConnectionStateChange: vi.fn<WeChatBleApi['offBLEConnectionStateChange']>(),
    onBLECharacteristicValueChange: vi.fn<WeChatBleApi['onBLECharacteristicValueChange']>(),
    offBLECharacteristicValueChange: vi.fn<WeChatBleApi['offBLECharacteristicValueChange']>(),
    writeBLECharacteristicValue: vi.fn<WeChatBleApi['writeBLECharacteristicValue']>().mockResolvedValue(ok),
  } satisfies WeChatBleApi
  let now = 1_700_000_000_000
  const transport = new WeChatBleTransport(api, { nowEpochMs: () => now }, 30, dongJingOptions)
  const event = (deviceId: string, value: ArrayBuffer) => ({
    deviceId, serviceId: BS_BT91.serviceUuid, characteristicId: BS_BT91.notifyUuid, value,
  })
  return { api, transport, event, ok, advanceEpoch: (ms: number) => { now += ms } }
}

function properties(overrides: Record<string, boolean>) {
  return { notify: false, indicate: false, read: false, write: false, writeNoResponse: false, writeDefault: false, ...overrides }
}

afterEach(() => vi.useRealTimers())

describe('微信 BLE 传输', () => {
  it('扫描合并同 ID 广播，保留两台同名设备并解除监听', async () => {
    vi.useFakeTimers()
    const { api, transport } = fixture()
    const task = transport.scan()
    await vi.advanceTimersByTimeAsync(0)
    const callback = api.onBluetoothDeviceFound.mock.calls[0][0]
    const device = { localName: 'BS-BT91', name: '', advertisServiceUUIDs: [], advertisData: new ArrayBuffer(0), RSSI: -50, serviceData: {} }
    callback({ devices: [
      { ...device, deviceId: 'one' }, { ...device, deviceId: 'one' },
      { ...device, deviceId: 'two' }, { ...device, deviceId: 'other', localName: 'other' },
    ] })
    await vi.advanceTimersByTimeAsync(30)
    expect(await task).toEqual([{ id: 'one', name: 'BS-BT91' }, { id: 'two', name: 'BS-BT91' }])
    expect(api.stopBluetoothDevicesDiscovery).toHaveBeenCalledOnce()
    expect(api.offBluetoothDeviceFound).toHaveBeenCalledWith(callback)
    await transport.dispose()
  })

  it('适配器首次关闭失败后仍能重新清理，成功后解绑监听', async () => {
    const { api, transport } = fixture()
    await transport.connect('one')
    api.closeBluetoothAdapter.mockRejectedValueOnce(new Error('关闭失败'))
    await expect(transport.suspend()).rejects.toThrow('关闭失败')
    expect(api.offBluetoothAdapterStateChange).not.toHaveBeenCalled()
    await transport.suspend()
    expect(api.closeBluetoothAdapter).toHaveBeenCalledTimes(2)
    expect(api.offBluetoothAdapterStateChange).toHaveBeenCalledOnce()
  })

  it('订阅后只发布匹配的字节流，复制原生缓冲区并忽略上条连接的回调', async () => {
    const { api, transport, event } = fixture()
    const listener = vi.fn()
    transport.onData(listener)
    await transport.connect('one')
    expect(api.notifyBLECharacteristicValueChange).toHaveBeenCalledWith({
      deviceId: 'one', serviceId: 'FFE5', characteristicId: 'FFE4', state: true,
    })
    const oldCallback = api.onBLECharacteristicValueChange.mock.calls[0][0]
    const bytes = new Uint8Array([0x55, 0x61])
    oldCallback(event('other', bytes.buffer))
    oldCallback(event('one', bytes.buffer))
    bytes.fill(0)
    expect(listener).toHaveBeenCalledExactlyOnceWith({
      data: new Uint8Array([0x55, 0x61]), timestamp: 1_700_000_000_000,
    })
    await transport.disconnect()
    await transport.connect('one')
    oldCallback(event('one', bytes.buffer))
    expect(listener).toHaveBeenCalledOnce()
    expect(api.offBLECharacteristicValueChange).toHaveBeenCalledWith(oldCallback)
    await transport.dispose()
  })

  it('保留特征订阅的 10007 错误，避免误报系统不支持 BLE', async () => {
    const { api, transport } = fixture()
    // 某些微信版本使用 supported 拼写，以错误码确认这是特征属性问题。
    api.notifyBLECharacteristicValueChange.mockRejectedValueOnce({
      errCode: 10007, errMsg: 'notifyBLECharacteristicValueChange:fail property not supported',
    })
    await expect(transport.connect('one')).rejects.toMatchObject({
      code: 'operation-failed', message: '订阅特征 FFE4失败（10007），设备特征不支持该操作。',
    })
    expect(api.closeBLEConnection).toHaveBeenCalledWith({ deviceId: 'one' })
    await transport.dispose()
  })

  it('系统返回 10009 时提示环境不支持 BLE', async () => {
    const { api, transport } = fixture()
    api.openBluetoothAdapter.mockRejectedValueOnce({ errCode: 10009, errMsg: 'openBluetoothAdapter:fail system not support' })
    await expect(transport.scan()).rejects.toMatchObject({
      code: 'unsupported', message: '此环境不支持低功耗蓝牙，请在手机微信中使用。',
    })
    await transport.dispose()
  })

  it('写入串行，断线后立即结束运行中与排队的写入', async () => {
    const { api, transport } = fixture()
    await transport.connect('one')
    api.writeBLECharacteristicValue.mockImplementationOnce(() => new Promise(() => {}))
    const first = expect(transport.write(Uint8Array.of(1))).rejects.toThrow('已取消')
    const second = expect(transport.write(Uint8Array.of(2))).rejects.toThrow('已取消')
    await Promise.resolve()
    expect(api.writeBLECharacteristicValue).toHaveBeenCalledOnce()
    api.onBLEConnectionStateChange.mock.calls[0][0]({ deviceId: 'one', connected: false })
    await Promise.all([first, second])
    await transport.dispose()
  })

  it('写入超时关闭连接，避免迟到的系统请求与新指令并发', async () => {
    vi.useFakeTimers()
    const { api, transport } = fixture()
    await transport.connect('one')
    api.writeBLECharacteristicValue.mockImplementationOnce(() => new Promise(() => {}))
    const failure = expect(transport.write(Uint8Array.of(1))).rejects.toThrow('写入超时')
    await vi.advanceTimersByTimeAsync(3000)
    await failure
    expect(api.closeBLEConnection).toHaveBeenCalledWith({ deviceId: 'one' })
    await transport.dispose()
  })

  it('把微信通知交给现有 SensorService，50Hz 已正确时只读寄存器', async () => {
    const { api, transport, event, ok, advanceEpoch } = fixture()
    const sensor = new SensorService(transport)
    const states: string[] = []
    const snapshots: SensorRuntimeSnapshot[] = []
    sensor.onSnapshot((snapshot) => { states.push(snapshot.state); snapshots.push(snapshot) })
    api.writeBLECharacteristicValue.mockImplementation(async ({ value }) => {
      const command = new Uint8Array(value)
      if (command[3] === BS_BT91_REGISTER.rate) {
        const frame = new Uint8Array(BS_BT91.realtimeFrameLength)
        frame.set([BS_BT91.frameHeader, BS_BT91.registerFrameType, BS_BT91_REGISTER.rate, 0, BS_BT91_OUTPUT_RATE.hz50, 0])
        api.onBLECharacteristicValueChange.mock.calls[0][0](event('one', frame.buffer.slice(0, 8)))
        api.onBLECharacteristicValueChange.mock.calls[0][0](event('one', frame.buffer.slice(8)))
      }
      return ok
    })
    await sensor.connect('one')
    expect(states).toContain('configuring')
    expect(states.at(-1)).toBe('connected')
    // 电量轮询在连接就绪后异步进入写队列。
    await vi.waitFor(() => {
      const registers = api.writeBLECharacteristicValue.mock.calls.map(([call]) => new Uint8Array(call.value)[3])
      expect(registers).toEqual([BS_BT91_REGISTER.rate, BS_BT91_REGISTER.battery])
    })
    // 50Hz 姿态流标定中心后，AngleY 向右，-AngleX 向前。
    sensor.startCalibration()
    const frame = new Uint8Array(BS_BT91.realtimeFrameLength)
    frame.set([BS_BT91.frameHeader, BS_BT91.realtimeFrameType])
    const notify = api.onBLECharacteristicValueChange.mock.calls[0][0]
    for (let sample = 0; sample <= 50; sample += 1) {
      advanceEpoch(20)
      notify(event('one', frame.buffer))
    }
    expect(snapshots.at(-1)?.gameInput).toMatchObject({ connected: true, calibrated: true, x: 0, y: 0 })
    const angles = new DataView(frame.buffer)
    angles.setInt16(14, -1820, true)
    angles.setInt16(16, 1820, true)
    advanceEpoch(20)
    notify(event('one', frame.buffer))
    expect(snapshots.at(-1)?.gameInput.x).toBeGreaterThan(0)
    expect(snapshots.at(-1)?.gameInput.y).toBeGreaterThan(0)
    await sensor.disconnect()
    await transport.dispose()
  })

  it('发现 Nordic UART 透传并完成 DongJing 初始化、姿态校准与方向转换', async () => {
    vi.useFakeTimers()
    const { api, transport, ok, advanceEpoch } = fixture()
    const serviceId = '6E400001-B5A3-F393-E0A9-E50E24DCCA9E'
    const notifyId = '6E400003-B5A3-F393-E0A9-E50E24DCCA9E'
    const writeId = '6E400002-B5A3-F393-E0A9-E50E24DCCA9E'
    const deviceId = 'uart'
    api.getBLEDeviceServices.mockResolvedValue({ ...ok, services: [{ uuid: serviceId, isPrimary: true }] })
    api.getBLEDeviceCharacteristics.mockResolvedValue({ ...ok, characteristics: [
      { uuid: notifyId, properties: properties({ notify: true }) },
      { uuid: writeId, properties: properties({ writeNoResponse: true }) },
    ] })
    const scan = transport.scan()
    await vi.advanceTimersByTimeAsync(0)
    api.onBluetoothDeviceFound.mock.calls[0][0]({ devices: [
      { deviceId, advertisServiceUUIDs: [serviceId.toLowerCase()] },
    ] })
    await vi.advanceTimersByTimeAsync(30)
    expect(await scan).toEqual([{ id: deviceId, name: 'DongJing 串口透传' }])

    const sensor = new SensorService(transport)
    const snapshots: SensorRuntimeSnapshot[] = []
    sensor.onSnapshot((snapshot) => snapshots.push(snapshot))
    const notify = (bytes: number[]) => api.onBLECharacteristicValueChange.mock.calls[0][0]({
      deviceId, serviceId, characteristicId: notifyId, value: Uint8Array.from(bytes).buffer,
    })
    api.writeBLECharacteristicValue.mockImplementation(async ({ value }) => {
      // 模拟有独立模块 ID 的透传应答，格式应答拆包，频率应答与首帧姿态粘包。
      if (new Uint8Array(value)[3] === 0x04) {
        notify([0xff, 0x5a, 0x2f, 0x06])
        notify([0x04, 0x00, 0xed])
      } else {
        notify([0x5a, 0x2f, 0x07, 0x03, 0x00, 0x32, 0xed, ...dongJingEuler(0, 0, 0)])
      }
      return ok
    })
    await sensor.connect(deviceId)
    expect(api.notifyBLECharacteristicValueChange).toHaveBeenCalledWith({
      deviceId, serviceId, characteristicId: notifyId, state: true, type: 'notification',
    })
    expect(snapshots.at(-1)).toMatchObject({ state: 'connected', orientationProtocol: 'dongjing', rateHz: 1 })

    sensor.startCalibration()
    for (let sample = 0; sample <= 50; sample += 1) {
      advanceEpoch(20)
      notify(dongJingEuler(0, 0, 0))
    }
    const corrupt = dongJingEuler(0, 0, 0)
    corrupt[10] = 0x00
    const tilted = dongJingEuler(1_200, 35_000, -1_000)
    advanceEpoch(20)
    notify([...corrupt, ...tilted.slice(0, 5)])
    notify(tilted.slice(5))
    expect(snapshots.at(-1)).toMatchObject({ rateHz: 50, frame: { angleX: -10, angleY: 12, angleZ: 350 } })
    expect(snapshots.at(-1)?.gameInput).toMatchObject({ connected: true, calibrated: true })
    expect(snapshots.at(-1)?.gameInput.x).toBeGreaterThan(0)
    // 350° 相对 0° 是向右 10°，正俯仰驱动向后，横滚仍保留在原始帧里。
    expect(snapshots.at(-1)?.gameInput.x).toBeCloseTo(9.5 / 19.5)
    expect(snapshots.at(-1)?.gameInput.y).toBeCloseTo(-11.5 / 19.5)

    // 校准与游戏共用映射。校验另外两个方向时加入不同横滚角，覆盖动作中的串轴。
    advanceEpoch(20)
    notify(dongJingEuler(0, 1_500, -1_500))
    expect(snapshots.at(-1)?.gameInput).toMatchObject({ x: expect.closeTo(-14.5 / 19.5), y: 0 })
    advanceEpoch(20)
    notify(dongJingEuler(-1_500, 0, 2_000))
    expect(snapshots.at(-1)?.gameInput).toMatchObject({ x: 0, y: expect.closeTo(14.5 / 19.5) })
    expect(sensor.motion.getRelativeMotion(snapshots.at(-1)!.frame!)).toMatchObject({ horizontalDeg: 0, verticalDeg: 15 })
    await sensor.readBattery()
    await vi.advanceTimersByTimeAsync(30_000)
    const writes = api.writeBLECharacteristicValue.mock.calls.map(([{ characteristicId, value }]) =>
      ({ characteristicId, bytes: Array.from(new Uint8Array(value)) }))
    expect(writes).toEqual([
      { characteristicId: writeId, bytes: [0x5a, 0x00, 0x06, 0x04, 0x00, 0xed] },
      { characteristicId: writeId, bytes: [0x5a, 0x00, 0x07, 0x03, 0x00, 0x32, 0xed] },
    ])
    await transport.dispose()
  })

  it('支持只广播名称的自定义通道，频率应答缺少欧拉角时关闭连接', async () => {
    vi.useFakeTimers()
    const { api, transport, ok } = fixture({
      name: 'WristBridge',
      profile: { serviceUuid: 'fff0', notifyUuid: 'fff1', writeUuid: 'fff2' },
    })
    api.getBLEDeviceServices.mockResolvedValue({ ...ok, services: [{ uuid: 'FFF0', isPrimary: true }] })
    api.getBLEDeviceCharacteristics.mockResolvedValue({ ...ok, characteristics: [
      { uuid: 'FFF1', properties: properties({ indicate: true }) },
      { uuid: 'FFF2', properties: properties({ write: true }) },
    ] })
    const scan = transport.scan()
    await vi.advanceTimersByTimeAsync(0)
    api.onBluetoothDeviceFound.mock.calls[0][0]({ devices: [{ deviceId: 'custom', name: 'WristBridge-42' }] })
    await vi.advanceTimersByTimeAsync(30)
    expect(await scan).toEqual([{ id: 'custom', name: 'WristBridge-42' }])

    const sensor = new SensorService(transport)
    const states: string[] = []
    sensor.onSnapshot(({ state }) => states.push(state))
    api.writeBLECharacteristicValue.mockImplementation(async ({ value }) => {
      const notify = api.onBLECharacteristicValueChange.mock.calls[0][0]
      notify({ deviceId: 'custom', serviceId: 'FFF0', characteristicId: 'FFF1', value })
      // 四元数包不算初始化成功，来自错误特征的欧拉角也不能通过。
      notify({ deviceId: 'custom', serviceId: 'FFF0', characteristicId: 'FFF1',
        value: Uint8Array.of(0x5a, 0, 13, 0x05, 0, 0, 0, 0, 0, 0, 0, 0, 0xed).buffer })
      notify({ deviceId: 'custom', serviceId: 'FFF0', characteristicId: 'FFF2', value: Uint8Array.from(dongJingEuler(0, 0, 0)).buffer })
      return ok
    })
    const failure = expect(sensor.connect('custom')).rejects.toThrow('未收到持续的欧拉角姿态')
    await vi.advanceTimersByTimeAsync(1500)
    await failure
    expect(states).not.toContain('connected')
    expect(api.closeBLEConnection).toHaveBeenCalledWith({ deviceId: 'custom' })
    await transport.dispose()
  })

  it('按名字发现 ChipFresh，用 FFF6 下的 FFF7 通知和写入', async () => {
    vi.useFakeTimers()
    const { api, transport, ok } = fixture()
    const deviceId = 'dongjing-chipfresh'
    const serviceId = '0000FFF6-0000-1000-8000-00805F9B34FB'
    const characteristicId = '0000FFF7-0000-1000-8000-00805F9B34FB'
    const scan = transport.scan()
    await vi.advanceTimersByTimeAsync(0)
    // 模块名也可能只在 name 中出现，单独广播 FFF6 的其它设备不加入列表。
    api.onBluetoothDeviceFound.mock.calls[0][0]({ devices: [
      { deviceId, name: 'ChipFresh', localName: 'BLE' },
      { deviceId: 'matter', name: 'Matter Device', advertisServiceUUIDs: [serviceId] },
    ] })
    await vi.advanceTimersByTimeAsync(30)
    expect(await scan).toEqual([{ id: deviceId, name: 'ChipFresh' }])

    api.getBLEDeviceServices.mockResolvedValue({ ...ok, services: [{ uuid: 'FFF0', isPrimary: true }, { uuid: serviceId, isPrimary: true }] })
    api.getBLEDeviceCharacteristics.mockResolvedValue({ ...ok, characteristics: [
      { uuid: 'FFF8', properties: properties({ write: true, writeNoResponse: true }) },
      { uuid: characteristicId, properties: properties({ notify: true, write: true, writeNoResponse: true }) },
    ] })
    await transport.connect(deviceId)
    expect(transport.getOrientationStream()?.protocol).toBe('dongjing')
    expect(api.notifyBLECharacteristicValueChange).toHaveBeenCalledWith({
      deviceId, serviceId, characteristicId, state: true, type: 'notification',
    })

    const data = Uint8Array.of(0x5a, 0, 5, 5, 0xed)
    await transport.write(data)
    expect(api.writeBLECharacteristicValue).toHaveBeenCalledWith(expect.objectContaining({ deviceId, serviceId, characteristicId }))
    const receive = vi.fn()
    transport.onData(receive)
    // 微信上报通知时即便使用短 UUID，也应匹配发现阶段返回的完整 UUID。
    api.onBLECharacteristicValueChange.mock.calls[0][0]({ deviceId, serviceId: 'fff6', characteristicId: 'fff7', value: data.buffer })
    expect(receive).toHaveBeenCalledWith({ data, timestamp: 1_700_000_000_000 })
    await transport.dispose()
  })

  it.each([true, false])('ChipFresh 逐个确认写入方式，备用特征返回格式应答=%s', async (responds) => {
    vi.useFakeTimers()
    const { api, transport, ok } = fixture()
    api.getBLEDeviceServices.mockResolvedValue({ ...ok, services: [{ uuid: 'FFF6', isPrimary: true }] })
    api.getBLEDeviceCharacteristics.mockResolvedValue({ ...ok, characteristics: [
      { uuid: 'FFF7', properties: properties({ notify: true, write: true, writeNoResponse: true }) },
      { uuid: 'FFF8', properties: properties({ write: true, writeNoResponse: true }) },
    ] })
    const scan = transport.scan()
    await vi.advanceTimersByTimeAsync(0)
    api.onBluetoothDeviceFound.mock.calls[0][0]({ devices: [{ deviceId: 'chipfresh', name: 'ChipFresh' }] })
    await vi.advanceTimersByTimeAsync(30)
    await scan

    const sensor = new SensorService(transport)
    const states: string[] = []
    sensor.onSnapshot(({ state }) => states.push(state))
    api.writeBLECharacteristicValue.mockImplementation(async ({ characteristicId, writeType, value }) => {
      // 第一种写法返回 10007，后续应继续尝试同一设备的其它写法。
      if (characteristicId === 'FFF7' && writeType === 'write') {
        throw { errCode: 10007, errMsg: 'writeBLECharacteristicValue:fail property not supported' }
      }
      if (responds && characteristicId === 'FFF8' && writeType === 'writeNoResponse') {
        const write = [...new Uint8Array(value)]
        const bytes = write[3] === 0x03 ? [...write, ...dongJingEuler(0, 0, 0)] : write
        api.onBLECharacteristicValueChange.mock.calls[0][0]({
          deviceId: 'chipfresh', serviceId: 'FFF6', characteristicId: 'FFF7', value: Uint8Array.from(bytes).buffer,
        })
      }
      return ok
    })
    const connection = sensor.connect('chipfresh')
    const result = responds ? expect(connection).resolves.toBeUndefined()
      : expect(connection).rejects.toThrow('已尝试 FFF7/FFF8 可用写入方式')
    await vi.advanceTimersByTimeAsync(6_500)
    await result
    const writes = api.writeBLECharacteristicValue.mock.calls.map(([{ characteristicId, writeType, value }]) =>
      [characteristicId, writeType, new Uint8Array(value)[3]])
    expect(writes.slice(0, 4)).toEqual([
      ['FFF7', 'write', 0x04], ['FFF7', 'writeNoResponse', 0x04],
      ['FFF8', 'write', 0x04], ['FFF8', 'writeNoResponse', 0x04],
    ])
    if (responds) {
      expect(writes.slice(4)).toEqual([['FFF8', 'writeNoResponse', 0x03]])
      expect(states.at(-1)).toBe('connected')
    } else {
      expect(writes).toHaveLength(4)
      expect(states).not.toContain('connected')
      expect(api.closeBLEConnection).toHaveBeenCalledWith({ deviceId: 'chipfresh' })
    }
    await transport.dispose()
  })

  it.each(['格式和频率应答', '持续欧拉角', '单次姿态通知', '无效通知'] as const)('ChipFresh 使用 FFF0 串口服务处理%s', async (response) => {
    vi.useFakeTimers()
    const { api, transport, ok, advanceEpoch } = fixture()
    const serviceId = '0000FFF0-0000-1000-8000-00805F9B34FB'
    const notifyId = '0000FFF1-0000-1000-8000-00805F9B34FB'
    const writeId = '0000FFF2-0000-1000-8000-00805F9B34FB'
    api.getBLEDeviceServices.mockResolvedValue({ ...ok, services: [
      { uuid: 'FFF6', isPrimary: true }, { uuid: serviceId, isPrimary: true },
    ] })
    api.getBLEDeviceCharacteristics.mockResolvedValue({ ...ok, characteristics: [
      { uuid: writeId, properties: properties({ writeNoResponse: true }) },
      { uuid: notifyId, properties: properties({ notify: true }) },
    ] })
    const scan = transport.scan()
    await vi.advanceTimersByTimeAsync(0)
    api.onBluetoothDeviceFound.mock.calls[0][0]({ devices: [{ deviceId: 'chipfresh', localName: 'ChipFresh' }] })
    await vi.advanceTimersByTimeAsync(30)
    await scan

    const sensor = new SensorService(transport)
    const snapshots: SensorRuntimeSnapshot[] = []
    sensor.onSnapshot((snapshot) => snapshots.push(snapshot))
    api.notifyBLECharacteristicValueChange.mockImplementation(async ({ type }) => {
      // 模拟设备只提供 Notify，省略订阅类型时微信按默认 Indicate 失败。
      if (type !== 'notification') throw { errCode: 10007, errMsg: 'property not supported' }
      return ok
    })
    const notify = (bytes: number[]) => api.onBLECharacteristicValueChange.mock.calls[0][0]({
      deviceId: 'chipfresh', serviceId: 'fff0', characteristicId: 'fff1', value: Uint8Array.from(bytes).buffer,
    })
    // 真机通知包含一个完整欧拉角帧，以及下一帧的开头。
    const euler = [0x5a, 0x00, 0x0b, 0x05, 0xf3, 0x3a, 0x01, 0xa1, 0x0e, 0x6a, 0xed]
    api.writeBLECharacteristicValue.mockImplementation(async ({ value }) => {
      const write = [...new Uint8Array(value)]
      if (response === '格式和频率应答') notify(write[3] === 0x03 ? [...write, ...euler] : write)
      else if (response === '无效通知') notify([0xff, 0xaa, 0x01])
      else if (write[3] === 0x04) notify([...euler, ...euler.slice(0, 5)])
      else if (response === '单次姿态通知') {
        // 即便一次 BLE 通知带有多帧，也不能证明设备在持续输出。
        notify([...euler.slice(5), ...euler, ...euler])
      } else {
        notify(euler.slice(5))
        for (const afterMs of [20, 40]) {
          setTimeout(() => {
            advanceEpoch(20)
            notify(euler)
          }, afterMs)
        }
      }
      return ok
    })
    const connection = sensor.connect('chipfresh')
    const ready = response === '格式和频率应答' || response === '持续欧拉角'
    const result = ready ? expect(connection).resolves.toBeUndefined()
      : expect(connection).rejects.toThrow(response === '无效通知'
        ? '已尝试 FFF2 可用写入方式，收到通知 FF AA 01，未匹配欧拉角应答'
        : '未收到持续的欧拉角姿态')
    await vi.advanceTimersByTimeAsync(2_000)
    await result

    expect(api.getBLEDeviceCharacteristics).toHaveBeenCalledExactlyOnceWith({ deviceId: 'chipfresh', serviceId })
    expect(api.notifyBLECharacteristicValueChange).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'chipfresh', serviceId, characteristicId: notifyId, state: true, type: 'notification',
    })
    const writes = api.writeBLECharacteristicValue.mock.calls.map(([{ characteristicId, writeType, value }]) =>
      [characteristicId, writeType, new Uint8Array(value)[3]])
    expect(writes).toEqual(response === '无效通知' ? [[writeId, 'writeNoResponse', 0x04]]
      : [[writeId, 'writeNoResponse', 0x04], [writeId, 'writeNoResponse', 0x03]])
    if (ready) expect(snapshots.at(-1)).toMatchObject({
      state: 'connected', orientationProtocol: 'dongjing', frame: { angleX: 36.9, angleY: -32.7, angleZ: 4.17 },
    })
    else expect(snapshots.some(({ state }) => state === 'connected')).toBe(false)
    await transport.dispose()
  })
})

/** 按厂家报文顺序生成三组大端角度，参数单位为 0.01 度。 */
function dongJingEuler(pitch: number, heading: number, roll: number): number[] {
  const bytes = Uint8Array.of(0x5a, 0x2f, 0x0b, 0x05, 0, 0, 0, 0, 0, 0, 0xed)
  const data = new DataView(bytes.buffer)
  data.setInt16(4, pitch)
  data.setUint16(6, heading)
  data.setInt16(8, roll)
  return Array.from(bytes)
}
