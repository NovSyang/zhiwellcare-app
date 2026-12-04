import {
  BS_BT91, isTerminalSensorTransportError, SensorTransportError, type IClock, type ISensorTransport,
  type SensorConnectionState, type SensorDataPacket, type SensorDevice,
} from '../../../../../src/core/shared'
import { DongJingOrientationStream } from './DongJingOrientationStream'
import {
  CHIP_FRESH_ALTERNATE_WRITE_UUID, CHIP_FRESH_FFF6_PROFILE, CHIP_FRESH_SERIAL_PROFILE, DONGJING_UART_PROFILES,
  matchesUuid, type BleSerialProfile, type DongJingBleOptions,
} from './WeChatBleProfiles'

type FoundCallback = (event: { devices: Array<{
  deviceId: string
  name?: string
  localName?: string
  advertisServiceUUIDs?: string[]
}> }) => void
type AdapterCallback = (event: { available: boolean }) => void
type ConnectionCallback = (event: { deviceId: string; connected: boolean }) => void
type DataCallback = (event: { deviceId: string; serviceId: string; characteristicId: string; value: ArrayBuffer }) => void
type DeviceOption = { deviceId: string }
type ServiceOption = DeviceOption & { serviceId: string }
type CharacteristicOption = ServiceOption & { characteristicId: string }
type WriteType = 'write' | 'writeNoResponse'
type NotifyType = 'notification' | 'indication'
type WriteChannel = { writeId: string; writeType?: WriteType }
type BleCharacteristic = {
  uuid: string
  properties: { notify: boolean; indicate: boolean; write: boolean; writeDefault?: boolean; writeNoResponse?: boolean }
}

/** 只描述微信桥接实际使用的字段，测试可在原 APP 的构建环境运行。 */
export interface WeChatBleApi {
  openBluetoothAdapter(): Promise<unknown>
  closeBluetoothAdapter(): Promise<unknown>
  getBluetoothAdapterState(): Promise<{ available: boolean }>
  startBluetoothDevicesDiscovery(options: { allowDuplicatesKey: boolean }): Promise<unknown>
  stopBluetoothDevicesDiscovery(): Promise<unknown>
  onBluetoothDeviceFound(callback: FoundCallback): void
  offBluetoothDeviceFound(callback: FoundCallback): void
  onBluetoothAdapterStateChange(callback: AdapterCallback): void
  offBluetoothAdapterStateChange(callback: AdapterCallback): void
  createBLEConnection(options: DeviceOption & { timeout: number }): Promise<unknown>
  closeBLEConnection(options: DeviceOption): Promise<unknown>
  getBLEDeviceServices(options: DeviceOption): Promise<{ services: Array<{ uuid: string }> }>
  getBLEDeviceCharacteristics(options: ServiceOption): Promise<{ characteristics: BleCharacteristic[] }>
  notifyBLECharacteristicValueChange(options: CharacteristicOption & { state: boolean; type?: NotifyType }): Promise<unknown>
  onBLEConnectionStateChange(callback: ConnectionCallback): void
  offBLEConnectionStateChange(callback: ConnectionCallback): void
  onBLECharacteristicValueChange(callback: DataCallback): void
  offBLECharacteristicValueChange(callback: DataCallback): void
  writeBLECharacteristicValue(options: CharacteristicOption & {
    writeType?: WriteType
    value: ArrayBuffer
  }): Promise<unknown>
}

interface Link {
  deviceId: string
  serviceId: string
  notifyId: string
  notifyType?: NotifyType
  writeChannel: WriteChannel
  orientationStream?: DongJingOrientationStream
  // 只在 ChipFresh 握手期间保留通知样本，便于区分无回包和回包格式异常。
  notifySample?: string | null
}

const CONNECT_TIMEOUT_MS = 10_000
const WRITE_TIMEOUT_MS = 3_000
const DEFAULT_WRITE_LIMIT = 20
const CHIP_FRESH_NOTIFY_SETTLE_MS = 150

/** 微信 BLE 每个连接拥有独立的监听、写队列和失效标记。 */
export class WeChatBleTransport implements ISensorTransport {
  private readonly dataListeners = new Set<(packet: SensorDataPacket) => void>()
  private readonly stateListeners = new Set<(state: SensorConnectionState) => void>()
  private state: SensorConnectionState = 'idle'
  private generation = 0
  private link: Link | null = null
  private scanning: Promise<SensorDevice[]> | null = null
  private connecting: Promise<void> | null = null
  private closing: Promise<void> | null = null
  private cancelScan: (() => void) | null = null
  private removeLinkListeners: (() => void) | null = null
  private cancelWrite: (() => void) | null = null
  private writeTail = Promise.resolve()
  private opened = false
  private disposed = false
  private readonly dongJingProfiles: readonly BleSerialProfile[]
  private namedDongJingDevices = new Set<string>()

  constructor(
    private readonly api: WeChatBleApi,
    private readonly clock: Pick<IClock, 'nowEpochMs'>,
    private readonly scanDurationMs = 2_500,
    private readonly dongJingOptions: DongJingBleOptions = {},
  ) {
    this.dongJingProfiles = dongJingOptions.profile
      ? [dongJingOptions.profile, ...DONGJING_UART_PROFILES] : DONGJING_UART_PROFILES
  }

  /** 只有串口透传连接使用 DongJing 解码器，BLE 生命周期仍由传输层管理。 */
  getOrientationStream(): DongJingOrientationStream | undefined {
    return this.link?.orientationStream
  }

  scan(): Promise<SensorDevice[]> {
    if (this.disposed || this.connecting || this.closing) return Promise.reject(cancelled())
    this.scanning ??= this.scanCandidates(this.generation).finally(() => { this.scanning = null })
    return this.scanning
  }

  async connect(deviceId: string): Promise<void> {
    if (this.disposed || this.connecting) throw cancelled()
    if (this.link || this.closing) await this.disconnect()
    this.cancelScan?.()
    await this.scanning?.catch(() => undefined)
    if (this.disposed || this.connecting || this.closing) throw cancelled()
    const generation = ++this.generation
    const job = this.connectLink(deviceId, generation)
    this.connecting = job
    try {
      await job
    } finally {
      this.connecting = null
    }
  }

  disconnect(): Promise<void> {
    if (this.closing) return this.closing
    const deviceId = this.link?.deviceId
    const connecting = this.connecting
    const scanning = this.scanning
    this.invalidateLink()
    this.closing = Promise.resolve().then(async () => {
      try {
        this.publish('disconnected')
        await scanning?.catch(() => undefined)
        await connecting?.catch(() => undefined)
        if (deviceId) await this.closeDevice(deviceId)
      } finally {
        this.closing = null
      }
    })
    return this.closing
  }

  /** 返回前台前重置蓝牙会话，下次连接重新订阅并校准。 */
  async suspend(): Promise<void> {
    try {
      await this.disconnect()
    } finally {
      await this.closeAdapter()
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    try {
      await this.suspend()
    } finally {
      this.dataListeners.clear()
      this.stateListeners.clear()
    }
  }

  write(data: Uint8Array): Promise<void> {
    const link = this.link
    if (!link) return Promise.reject(cancelled())
    if (!data.length || data.length > DEFAULT_WRITE_LIMIT) {
      return Promise.reject(new SensorTransportError('operation-failed', '蓝牙指令长度无效。'))
    }
    // 复制字节区间，避免调用方复用缓冲区影响排队中的命令。
    const value = new Uint8Array(data).buffer
    const job = this.writeTail.then(() => this.writeToLink(link, value))
    this.writeTail = job.catch(() => undefined)
    return job
  }

  onData(callback: (packet: SensorDataPacket) => void): () => void {
    this.dataListeners.add(callback)
    return () => this.dataListeners.delete(callback)
  }

  onStateChanged(callback: (state: SensorConnectionState) => void): () => void {
    this.stateListeners.add(callback)
    callback(this.state)
    return () => this.stateListeners.delete(callback)
  }

  private async scanCandidates(generation: number): Promise<SensorDevice[]> {
    const devices = new Map<string, SensorDevice>()
    const namedDongJingDevices = new Set<string>()
    const configuredName = this.dongJingOptions.name?.trim().toLowerCase()
    const onFound: FoundCallback = ({ devices: found }) => {
      if (generation !== this.generation) return
      for (const device of found) {
        if (!device.deviceId?.trim()) continue
        const localName = device.localName?.trim()
        const deviceName = device.name?.trim()
        const name = localName || deviceName || ''
        const advertised = (expected: string) => device.advertisServiceUUIDs?.some((uuid) => matchesUuid(uuid, expected))
        // ChipFresh 可能只广播名称，FFF6 也见于 Matter 设备，因此通过名字识别透传候选项。
        const dongJingName = [localName, deviceName].find((value) => value && (
          /dong[\s_-]*jing|东经|chip[\s_-]*fresh/i.test(value) || (configuredName && value.toLowerCase().includes(configuredName))
        ))
        const bsBt91 = advertised(BS_BT91.serviceUuid) || /(bs|bt91|wobble|zwkl-wrist|不倒翁)/i.test(name)
        const dongJing = dongJingName || this.dongJingProfiles.some(({ serviceUuid }) => advertised(serviceUuid))
        if (!bsBt91 && !dongJing) continue
        if (dongJingName) namedDongJingDevices.add(device.deviceId)
        const displayName = dongJingName || name || devices.get(device.deviceId)?.name || (bsBt91 ? 'BS-BT91' : 'DongJing 串口透传')
        // 仅保存微信明确返回的 MAC 形式地址，UUID 和广播名称都不能用来推断地址。
        const address = /^([\da-f]{2}:){5}[\da-f]{2}$/i.test(device.deviceId) ? device.deviceId.toUpperCase() : undefined
        devices.set(device.deviceId, { id: device.deviceId, name: displayName, ...(address ? { address } : {}) })
      }
    }
    try {
      await this.openAdapter()
      this.ensureCurrent(generation)
      if (!this.link) this.publish('scanning')
      this.api.onBluetoothDeviceFound(onFound)
      let discoveryStarted = false
      try {
        await this.api.startBluetoothDevicesDiscovery({ allowDuplicatesKey: true })
        discoveryStarted = true
        this.ensureCurrent(generation)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.scanDurationMs)
          this.cancelScan = () => { clearTimeout(timer); resolve() }
        })
        this.ensureCurrent(generation)
        this.namedDongJingDevices = namedDongJingDevices
        const results = [...devices.values()]
        // 同一扫描出现重复地址时，仅保留各自的精确 ID，不把地址用于绑定恢复。
        return results.map((device) => device.address && results.some((other) => other.id !== device.id && other.address === device.address)
          ? { id: device.id, name: device.name } : device)
      } finally {
        this.cancelScan = null
        this.api.offBluetoothDeviceFound(onFound)
        if (discoveryStarted) await this.api.stopBluetoothDevicesDiscovery()
      }
    } catch (error) {
      throw mapBleError(error, '扫描设备')
    } finally {
      if (generation === this.generation && this.state === 'scanning') this.publish('idle')
    }
  }

  private async connectLink(deviceId: string, generation: number): Promise<void> {
    let connected = false
    try {
      this.publish('connecting')
      await this.openAdapter()
      this.ensureCurrent(generation)
      this.listenForLink(deviceId, generation)
      await this.api.createBLEConnection({ deviceId, timeout: CONNECT_TIMEOUT_MS })
      connected = true
      this.ensureCurrent(generation)
      this.publish('discovering')
      const link = await this.discoverLink(deviceId, generation)
      this.ensureCurrent(generation)
      this.publish('subscribing')
      try {
        await this.api.notifyBLECharacteristicValueChange({
          deviceId, serviceId: link.serviceId, characteristicId: link.notifyId, state: true,
          ...(link.notifyType ? { type: link.notifyType } : {}),
        })
      } catch (error) {
        // 保留订阅失败的具体特征，方便与 BLE 调试助手的属性对照。
        throw mapBleError(error, `订阅特征 ${displayUuid(link.notifyId)}`)
      }
      this.ensureCurrent(generation)
      this.link = link
      this.publish('connected')
    } catch (error) {
      if (generation === this.generation) {
        this.invalidateLink()
        this.publish('error')
      }
      if (connected) {
        try { await this.closeDevice(deviceId) } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], '连接失败，且蓝牙连接清理失败。')
        }
      }
      throw mapBleError(error, '连接设备')
    }
  }

  /** 以实际发现的特征和权限打开通道，且保留微信返回的原始 UUID。 */
  private async discoverLink(deviceId: string, generation: number): Promise<Link> {
    const { services } = await this.api.getBLEDeviceServices({ deviceId })
    this.ensureCurrent(generation)
    const dongJing = this.dongJingProfiles.map((profile) => ({ profile, serial: true }))
    const bsBt91 = { profile: BS_BT91, serial: false }
    // ChipFresh 同时公开 FFF0 和 FFF6 时，优先使用实物确认的 FFF0 串口特征。
    const profiles = this.namedDongJingDevices.has(deviceId)
      ? [...dongJing, { profile: CHIP_FRESH_SERIAL_PROFILE, serial: true }, { profile: CHIP_FRESH_FFF6_PROFILE, serial: true }, bsBt91]
      : [bsBt91, ...dongJing]
    for (const { profile, serial } of profiles) {
      const service = services.find(({ uuid }) => matchesUuid(uuid, profile.serviceUuid))
      if (!service) continue
      const serviceId = service.uuid
      const { characteristics } = await this.api.getBLEDeviceCharacteristics({ deviceId, serviceId })
      this.ensureCurrent(generation)
      const notify = characteristics.find(({ uuid, properties }) =>
        matchesUuid(uuid, profile.notifyUuid) && (properties.notify || properties.indicate))
      const fff6ChipFresh = profile === CHIP_FRESH_FFF6_PROFILE
      const chipFresh = fff6ChipFresh || profile === CHIP_FRESH_SERIAL_PROFILE
      const writeUuids = fff6ChipFresh ? [profile.writeUuid, CHIP_FRESH_ALTERNATE_WRITE_UUID] : [profile.writeUuid]
      const writers = getWriteChannels(characteristics, writeUuids, chipFresh)
      const [writeChannel] = writers
      if (!notify || !writeChannel) continue
      const link: Link = { deviceId, serviceId, notifyId: notify.uuid, writeChannel }
      if (serial) {
        // 透传模块按实际属性选择订阅类型，FFF1 仅支持 notification。
        link.notifyType = notify.properties.notify ? 'notification' : 'indication'
        link.orientationStream = new DongJingOrientationStream(
          chipFresh ? (confirmEuler) => this.confirmChipFreshChannel(link, writers, confirmEuler) : undefined,
        )
      }
      return link
    }
    throw new SensorTransportError('operation-failed', '设备缺少可用的 BS-BT91 或 DongJing 串口透传服务。')
  }

  /** 用格式应答或有效姿态识别欧拉角通道，再由协议检查实时输出。 */
  private async confirmChipFreshChannel(link: Link, writers: WriteChannel[], confirmEuler: () => Promise<void>): Promise<void> {
    let lastFailure: unknown
    link.notifySample = null
    try {
      // 部分手机订阅后立即写入会失败，给系统留出完成订阅的时间。
      await new Promise<void>((resolve) => setTimeout(resolve, CHIP_FRESH_NOTIFY_SETTLE_MS))
      for (const writer of writers) {
        if (this.link !== link) throw cancelled()
        link.writeChannel = writer
        try {
          await confirmEuler()
          return
        } catch (failure) {
          if (this.link !== link || isTerminalSensorTransportError(failure)) throw failure
          lastFailure = failure
        }
      }
      const attempted = new Set(writers.map(({ writeId }) => displayUuid(writeId)))
      const detail = link.notifySample ? `收到通知 ${link.notifySample}，未匹配欧拉角应答` : '没有收到数据通知'
      // 若写入接口直接报错，同时显示操作阶段和微信错误码。
      const writeFailure = lastFailure instanceof SensorTransportError ? ` ${lastFailure.message}` : ''
      throw new Error(`DongJing 未确认欧拉角格式。已尝试 ${[...attempted].join('/')} 可用写入方式，${detail}。${writeFailure}`, { cause: lastFailure })
    } finally {
      link.notifySample = undefined
    }
  }

  private listenForLink(deviceId: string, generation: number): void {
    const onState: ConnectionCallback = (event) => {
      if (!event.connected && event.deviceId === deviceId && generation === this.generation) {
        this.invalidateLink()
        this.publish('disconnected')
      }
    }
    const onData: DataCallback = (event) => {
      const link = this.link
      if (!link || generation !== this.generation || event.deviceId !== deviceId
        || !matchesUuid(event.serviceId, link.serviceId)
        || !matchesUuid(event.characteristicId, link.notifyId)) return
      const packet = { data: new Uint8Array(event.value.slice(0)), timestamp: this.clock.nowEpochMs() }
      if (link.notifySample !== undefined && packet.data.length) {
        // 只保留一小段原始通知，便于核对报文且避免高频数据撑大错误信息。
        link.notifySample = Array.from(packet.data.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join(' ').toUpperCase()
      }
      for (const callback of this.dataListeners) callback(packet)
    }
    this.api.onBLEConnectionStateChange(onState)
    this.api.onBLECharacteristicValueChange(onData)
    this.removeLinkListeners = () => {
      this.api.offBLEConnectionStateChange(onState)
      this.api.offBLECharacteristicValueChange(onData)
    }
  }

  private async writeToLink(link: Link, value: ArrayBuffer): Promise<void> {
    if (link !== this.link) throw cancelled()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      this.cancelWrite = () => reject(cancelled())
      timer = setTimeout(() => {
        reject(new SensorTransportError('operation-failed', '蓝牙写入超时，请重新连接设备。'))
        // 原生请求仍可能挂起，必须先断开才能执行下一条指令。
        void this.disconnect().catch((error: unknown) => console.warn('清理蓝牙连接失败', mapBleError(error, '断开设备').message))
      }, WRITE_TIMEOUT_MS)
    })
    try {
      await Promise.race([timeout, this.api.writeBLECharacteristicValue({
        deviceId: link.deviceId, serviceId: link.serviceId, characteristicId: link.writeChannel.writeId,
        writeType: link.writeChannel.writeType, value,
      })])
    } catch (error) {
      throw mapBleError(error, `写入特征 ${displayUuid(link.writeChannel.writeId)}`)
    } finally {
      clearTimeout(timer)
      this.cancelWrite = null
    }
  }

  private readonly handleAdapterState: AdapterCallback = ({ available }) => {
    if (!available && !this.disposed && (this.scanning || this.connecting || this.link)) {
      this.invalidateLink()
      this.publish('disconnected')
    }
  }

  private async openAdapter(): Promise<void> {
    if (!this.opened) {
      await this.api.openBluetoothAdapter()
      this.opened = true
      this.api.onBluetoothAdapterStateChange(this.handleAdapterState)
    }
    const { available } = await this.api.getBluetoothAdapterState()
    if (!available) throw new SensorTransportError('bluetooth-disabled', '请打开手机蓝牙后重试。')
  }

  private async closeAdapter(): Promise<void> {
    if (!this.opened) return
    // 关闭失败时保留打开状态，让下一次清理能继续重试。
    await this.api.closeBluetoothAdapter()
    this.opened = false
    this.api.offBluetoothAdapterStateChange(this.handleAdapterState)
  }

  private async closeDevice(deviceId: string): Promise<void> {
    try { await this.api.closeBLEConnection({ deviceId }) } catch (error) {
      // 对端已经断开时，微信可能返回 no connection。
      if (bleCode(error) !== 10006) throw mapBleError(error, '断开设备')
    }
  }

  private invalidateLink(): void {
    this.generation += 1
    this.link = null
    this.cancelScan?.()
    this.cancelWrite?.()
    this.removeLinkListeners?.()
    this.removeLinkListeners = null
  }

  private ensureCurrent(generation: number): void {
    if (this.disposed || generation !== this.generation) throw cancelled()
  }

  private publish(state: SensorConnectionState): void {
    if (this.state === state) return
    this.state = state
    for (const callback of this.stateListeners) callback(state)
  }
}

/** 对已知特征生成写入选项，旧设备继续由微信决定双模式特征的默认写法。 */
function getWriteChannels(characteristics: BleCharacteristic[], uuids: readonly string[], explicitModes = false): WriteChannel[] {
  return uuids.flatMap((uuid): WriteChannel[] => {
    const write = characteristics.find(({ uuid: actual }) => matchesUuid(actual, uuid))
    if (!write) return []
    const { uuid: writeId, properties } = write
    const withResponse = properties.write || properties.writeDefault
    if (withResponse && properties.writeNoResponse) {
      return explicitModes ? [{ writeId, writeType: 'write' }, { writeId, writeType: 'writeNoResponse' }] : [{ writeId }]
    }
    if (withResponse) return [{ writeId, writeType: 'write' }]
    return properties.writeNoResponse ? [{ writeId, writeType: 'writeNoResponse' }] : []
  })
}

function cancelled(): SensorTransportError {
  return new SensorTransportError('operation-failed', '蓝牙操作已取消或设备已断开。')
}

function bleCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('errCode' in error)) return undefined
  return typeof error.errCode === 'number' ? error.errCode : undefined
}

/** 错误提示用短 UUID 显示特征，实际 BLE 调用仍传入完整原值。 */
function displayUuid(uuid: string): string {
  return uuid.replace(/^0000([0-9a-f]{4})-0000-1000-8000-00805f9[ab]34fb$/i, '$1').toUpperCase()
}

/** 将微信错误映射到共享重试策略，界面无需解析平台错误码。 */
function mapBleError(error: unknown, action: string): SensorTransportError {
  if (error instanceof SensorTransportError) return error
  const code = bleCode(error)
  const reason = error && typeof error === 'object' && 'errMsg' in error ? String(error.errMsg) : String(error)
  // 10007 仅表示某个特征不支持这次操作，10009 才表示系统不支持 BLE。
  if (code === 10007 || (code === undefined && /\b(?:property|characteristic)\b.*\bnot support(?:ed)?\b/i.test(reason))) {
    return new SensorTransportError('operation-failed', `${action}失败（10007），设备特征不支持该操作。`, { cause: error })
  }
  if (code === 10009 || (code === undefined && /\b(?:system|platform|ble|bluetooth)\s+(?:is\s+)?not support(?:ed)?\b/i.test(reason))) {
    return new SensorTransportError('unsupported', '此环境不支持低功耗蓝牙，请在手机微信中使用。')
  }
  if (/authorize|permission|auth deny/i.test(reason)) {
    return new SensorTransportError('permission-denied', '蓝牙权限未开启，请在手机设置中允许微信使用蓝牙。')
  }
  if (code === 10001) return new SensorTransportError('bluetooth-disabled', '请打开手机蓝牙后重试。')
  return new SensorTransportError('operation-failed', `${action}失败${code === undefined ? '' : `（${code}）`}，请重试。`, { cause: error })
}
