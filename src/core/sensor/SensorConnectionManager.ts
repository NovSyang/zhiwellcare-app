import type { PendingSensorConnection, SensorRuntimeSnapshot } from './SensorService'
import type { DeviceBinding, IDeviceBindingRepository } from './DeviceBinding'
import { matchBoundDevice } from './DeviceBinding'
import type { SensorDevice } from './SensorDevice'
import type { ConnectionOperation } from './ConnectionOperation'
import { isTerminalSensorTransportError } from './SensorTransportError'
import type { SensorMountingMode } from './SensorMountingMode'
import { isConfirmedProductBinding, matchProductDevice, type SensorProductBindingRepository } from './SensorProductBindingRepository'
import { getMountingModeByProduct, type SensorProductType } from './SensorProductType'

/** 自动恢复连接的独立状态，不与底层 BLE 状态混在一起。 */
export type ReconnectState = 'idle' | 'reconnecting' | 'waiting-user'

/** 首次连接加三次重试，避免无限扫描占用蓝牙资源。 */
const CONNECTION_ATTEMPT_DELAYS_MS = [0, 1000, 2000, 5000] as const
const MAX_CONNECTION_ATTEMPTS = CONNECTION_ATTEMPT_DELAYS_MS.length

export interface SensorConnectionSnapshot {
  reconnectState: ReconnectState
  binding: DeviceBinding | null
  operation: ConnectionOperation
  /** 当前总尝试序号，范围为 1 到 4；没有工作流时为 0。 */
  attemptNumber: number
  /** 0 表示首次尝试，1 到 3 分别表示三次重试；没有工作流时为 0。 */
  retryIndex: number
  maxAttempts: number
  message: string | null
}

/** 连接管理实际需要的最小传感器能力，便于独立单元测试。 */
export interface SensorConnectionPort {
  scan(): Promise<SensorDevice[]>
  /** 返回实际使用的安装模式，未启用适配的平台可沿用 void。 */
  connect(deviceId: string, mountingMode?: SensorMountingMode): Promise<SensorMountingMode | void>
  disconnect(): Promise<void>
  resetCalibration(): void
  onSnapshot(callback: (snapshot: Pick<SensorRuntimeSnapshot, 'state'>) => void): () => void
}

type WaitFunction = (milliseconds: number) => Promise<void>
type MatchDevice = (binding: DeviceBinding, devices: SensorDevice[]) => SensorDevice | null
type ProductSelection = 'request' | 'require-existing' | 'replace'

interface ProductBindingOptions {
  repository: Pick<SensorProductBindingRepository, 'find' | 'save'>
  connectPending: (deviceId: string) => Promise<PendingSensorConnection>
  chooseProduct: () => Promise<SensorProductType>
}

/** 自动恢复时没有页面可以接收型号选择，交回设备页手动处理。 */
class ProductSelectionRequired extends Error {
  constructor() { super('请在设备页重新选择设备并确认型号。') }
}

/** 蓝牙建立后的确认或存储异常应交给用户处理，避免重复弹出选择。 */
class ProductBindingError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : '保存设备型号失败，请重试。', { cause })
  }
}

/**
 * 协调设备绑定与异常断线恢复；Transport 仍只负责原生 IPC。
 * 重连成功总会清除旧中心校准，避免旧零点用于新会话。
 */
export class SensorConnectionManager {
  private binding: DeviceBinding | null = null
  private reconnectState: ReconnectState = 'idle'
  private operation: ConnectionOperation = 'idle'
  private attemptNumber = 0
  private retryIndex = 0
  private message: string | null = null
  private manualDisconnect = false
  private previousState = 'idle'
  private listeners = new Set<(snapshot: SensorConnectionSnapshot) => void>()
  private unsubscribe: (() => void) | null = null
  private workflowVersion = 0
  private bindingWrites = Promise.resolve()

  constructor(
    private readonly sensor: SensorConnectionPort,
    private readonly repository: IDeviceBindingRepository,
    private readonly wait: WaitFunction = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    // 微信可选用更严格的绑定策略，避免不同手机的广播名冒充唯一标识。
    private readonly matchDevice: MatchDevice = matchBoundDevice,
    // 小程序用全局动作协调器接管掉线恢复，APP 继续使用原有默认入口。
    private readonly recoverAfterDrop?: () => void,
    // APP 仍使用原来的单绑定流程，小程序才启用两阶段保存。
    private readonly products?: ProductBindingOptions,
  ) {}

  async initialize(): Promise<void> {
    this.binding = await this.repository.load()
    this.unsubscribe ??= this.sensor.onSnapshot((snapshot) => this.handleSensorState(snapshot.state))
    this.publish()
  }

  dispose(): void {
    this.cancelCurrentWorkflow()
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  onChanged(callback: (snapshot: SensorConnectionSnapshot) => void): () => void {
    this.listeners.add(callback)
    callback(this.getSnapshot())
    return () => this.listeners.delete(callback)
  }

  getSnapshot(): SensorConnectionSnapshot {
    return {
      reconnectState: this.reconnectState,
      binding: this.binding ? { ...this.binding } : null,
      operation: this.operation,
      attemptNumber: this.attemptNumber,
      retryIndex: this.retryIndex,
      maxAttempts: MAX_CONNECTION_ATTEMPTS,
      message: this.message,
    }
  }

  /** 首次选择设备时保存绑定；页面无需直接调用底层传感器连接。 */
  async connect(device: SensorDevice, mountingMode?: SensorMountingMode): Promise<void> {
    const workflowId = this.beginWorkflow('switch-device')
    try {
      await this.connectAndSave(device, workflowId, mountingMode)
    } catch (error) {
      // 连接失败后结束忙碌状态，允许用户再次选择设备。
      if (this.isWorkflowCurrent(workflowId)) this.finishWaitingUser('连接失败，请重新选择设备。')
      throw error
    }
  }

  async disconnectManually(): Promise<void> {
    this.cancelCurrentWorkflow()
    const workflowId = this.workflowVersion
    this.manualDisconnect = true
    try {
      await this.sensor.disconnect()
    } finally {
      this.manualDisconnect = false
      await this.bindingWrites
      if (this.isWorkflowCurrent(workflowId)) this.finishIdle()
    }
  }

  /** 忘记设备同时断开 BLE，但不会影响 ROM、历史记录或回放。 */
  async forgetCurrentDevice(): Promise<void> {
    this.cancelCurrentWorkflow()
    const workflowId = this.workflowVersion
    this.manualDisconnect = true
    try {
      await this.sensor.disconnect()
    } finally {
      this.manualDisconnect = false
    }
    await this.writeBinding(async () => {
      if (!this.isWorkflowCurrent(workflowId)) return
      await this.repository.clear()
      this.binding = null
    })
    if (!this.isWorkflowCurrent(workflowId)) return
    this.sensor.resetCalibration()
    this.finishIdle()
  }

  /** 软件启动时仅恢复已绑定的设备，绝不自动绑定陌生设备。 */
  async startupConnect(): Promise<void> {
    if (!this.binding || this.previousState === 'connected') return
    await this.runBoundDeviceWorkflow('startup')
  }

  /** 用户主动重连时，已连接设备也会先安全断开后再按完整重试规则连接。 */
  async reconnectNow(allowProductSelection = false): Promise<void> {
    if (!this.binding) {
      this.finishWaitingUser('尚未选择训练设备，请点击“更换设备”进行选择。')
      return
    }
    this.cancelCurrentWorkflow()
    const workflowId = this.workflowVersion
    if (this.previousState === 'connected') {
      this.manualDisconnect = true
      try {
        await this.sensor.disconnect()
      } finally {
        this.manualDisconnect = false
      }
    }
    if (!this.isWorkflowCurrent(workflowId)) return
    this.sensor.resetCalibration()
    await this.runBoundDeviceWorkflow('manual-reconnect', allowProductSelection ? 'request' : 'require-existing')
  }

  /** 训练期间异常掉线后自动恢复；调用方不需要自行组合扫描和连接。 */
  async reconnectAfterDrop(): Promise<void> {
    if (!this.binding || this.operation !== 'idle') return
    this.sensor.resetCalibration()
    await this.runBoundDeviceWorkflow('runtime-reconnect')
  }

  /** 选择新设备后才断开旧设备，失败时保留旧绑定并尝试恢复旧设备。 */
  async switchDevice(device: SensorDevice, restorePrevious = true, mountingMode?: SensorMountingMode, replaceProduct = false): Promise<void> {
    const oldBinding = this.binding ? { ...this.binding } : null
    const workflowId = this.beginWorkflow('switch-device')
    try {
      if (this.previousState === 'connected') {
        this.manualDisconnect = true
        try {
          await this.sensor.disconnect()
        } finally {
          this.manualDisconnect = false
        }
      }
      if (!this.isWorkflowCurrent(workflowId)) return
      await this.connectAndSave(device, workflowId, mountingMode, replaceProduct ? 'replace' : 'request')
    } catch (error) {
      // 后台或主动断开已取消本次切换时，旧任务不得发起重连。
      if (!this.isWorkflowCurrent(workflowId)) throw error
      if (oldBinding && restorePrevious) {
        await this.runBoundDeviceWorkflow('manual-reconnect')
      } else {
        this.finishWaitingUser('新设备连接失败，请重新选择训练设备。')
      }
      throw error
    }
  }

  /** 重新选型前保留原绑定，取消或写入失败可按原型号重连。 */
  async rebindProduct(): Promise<void> {
    const binding = this.binding
    if (!this.products || !binding || this.previousState !== 'connected' || binding.protocol !== 'bs-bt91') {
      throw new Error('请先连接需要重新绑定的腕部训练设备。')
    }
    await this.switchDevice({ id: binding.deviceId, address: binding.address, name: binding.name }, false, undefined, true)
  }

  /** 供首次设置和更换设备使用的受控扫描，不允许页面直接访问 BLE。 */
  async discoverDevicesForSelection(): Promise<SensorDevice[]> {
    const workflowId = ++this.workflowVersion
    this.operation = 'idle'
    this.reconnectState = 'idle'
    this.message = null
    this.publish()

    for (const delay of CONNECTION_ATTEMPT_DELAYS_MS) {
      if (delay > 0) await this.wait(delay)
      if (!this.isWorkflowCurrent(workflowId)) return []
      try {
        const devices = await this.sensor.scan()
        if (!this.isWorkflowCurrent(workflowId)) return []
        if (devices.length > 0) return devices
      } catch (error) {
        // 权限和蓝牙开关不会通过短时间重试恢复，立即交给用户处理。
        if (isTerminalSensorTransportError(error)) {
          if (this.isWorkflowCurrent(workflowId)) this.finishWaitingUser(error.message)
          throw error
        }
      }
    }
    return []
  }

  /** 使等待、扫描或连接返回后的旧工作流不再继续业务步骤。 */
  cancelCurrentWorkflow(): void {
    this.workflowVersion += 1
    this.finishIdle()
  }

  private handleSensorState(state: string): void {
    const wasConnected = this.previousState === 'connected'
    this.previousState = state
    if (wasConnected && (state === 'disconnected' || state === 'error') && !this.manualDisconnect) {
      this.sensor.resetCalibration()
      if (this.recoverAfterDrop) this.recoverAfterDrop()
      else void this.reconnectAfterDrop()
    }
    if (state === 'disconnected' && this.manualDisconnect) this.manualDisconnect = false
  }

  private async runBoundDeviceWorkflow(operation: Exclude<ConnectionOperation, 'idle' | 'switch-device'>,
    selection: ProductSelection = 'require-existing'): Promise<void> {
    if (!this.binding) return
    const workflowId = this.beginWorkflow(operation)
    for (let index = 0; index < CONNECTION_ATTEMPT_DELAYS_MS.length; index += 1) {
      const delay = CONNECTION_ATTEMPT_DELAYS_MS[index]
      this.attemptNumber = index + 1
      this.retryIndex = index
      this.message = connectionAttemptMessage(index)
      this.publish()
      if (delay > 0) await this.wait(delay)
      if (!this.isWorkflowCurrent(workflowId)) return
      try {
        const devices = await this.sensor.scan()
        if (!this.isWorkflowCurrent(workflowId)) return
        const binding: DeviceBinding | null = this.binding
        const match = this.products ? matchProductDevice : this.matchDevice
        const device: SensorDevice | null = binding ? match(binding, devices) : null
        if (!binding || !device) continue
        // 启动、掉线、主动重连和失败回退都用已保存的安装方向。
        await this.connectAndSave(device, workflowId, binding.mountingMode, selection)
        return
      } catch (error) {
        if (!this.isWorkflowCurrent(workflowId)) return
        if (error instanceof ProductSelectionRequired || error instanceof ProductBindingError || isTerminalSensorTransportError(error)) {
          this.finishWaitingUser(error.message)
          return
        }
        // 普通扫描或连接失败后仍按照既有退避策略继续尝试。
      }
    }
    if (this.isWorkflowCurrent(workflowId)) {
      this.finishWaitingUser('未能连接训练设备，请点击右上角设备状态重新连接或更换设备。')
    }
  }

  private beginWorkflow(operation: Exclude<ConnectionOperation, 'idle'>): number {
    const workflowId = ++this.workflowVersion
    this.operation = operation
    this.reconnectState = 'reconnecting'
    this.attemptNumber = 0
    this.retryIndex = 0
    this.message = operation === 'switch-device' ? '正在连接新训练设备…' : '正在搜索并连接训练设备…'
    this.publish()
    return workflowId
  }

  private async connectAndSave(device: SensorDevice, workflowId: number, mountingMode?: SensorMountingMode,
    selection: ProductSelection = 'request'): Promise<void> {
    this.attemptNumber = 1
    this.retryIndex = 0
    this.publish()
    if (this.products) {
      await this.connectProductAndSave(this.products, device, workflowId, selection)
      if (this.isWorkflowCurrent(workflowId)) this.finishIdle()
      return
    }
    const appliedMode = mountingMode === undefined
      ? await this.sensor.connect(device.id)
      : await this.sensor.connect(device.id, mountingMode)
    if (!this.isWorkflowCurrent(workflowId)) return
    // 连接成功后才保存，透传设备以实际协议返回的方向为准。
    const binding: DeviceBinding = { deviceId: device.id, address: device.address, name: device.name, updatedAt: Date.now() }
    if (appliedMode || mountingMode) binding.mountingMode = appliedMode || mountingMode
    try {
      await this.writeBinding(async () => {
        if (!this.isWorkflowCurrent(workflowId)) return
        await this.repository.save(binding)
        this.binding = binding
      })
    } catch (error) {
      if (this.isWorkflowCurrent(workflowId)) await this.sensor.disconnect().catch(() => undefined)
      throw error
    }
    if (!this.isWorkflowCurrent(workflowId)) return
    this.sensor.resetCalibration()
    this.finishIdle()
  }

  private async connectProductAndSave(products: ProductBindingOptions, device: SensorDevice,
    workflowId: number, selection: ProductSelection): Promise<void> {
    const assertCurrent = () => {
      if (!this.isWorkflowCurrent(workflowId)) throw new Error('设备操作已取消。')
    }
    if (!device.id.trim()) throw new Error('无法确认蓝牙设备身份，请重新扫描。')
    const connection = await products.connectPending(device.id)
    try {
      assertCurrent()
      const known = products.repository.find(device)
      const binding: DeviceBinding = {
        deviceId: device.id, address: device.address ?? known?.address, name: device.name,
        updatedAt: Date.now(), protocol: connection.protocol,
      }
      if (connection.protocol === 'bs-bt91') {
        const knownProduct = isConfirmedProductBinding(known) ? known.productType : undefined
        if (selection === 'require-existing' && !knownProduct) throw new ProductSelectionRequired()
        binding.productType = knownProduct && selection !== 'replace' ? knownProduct : await products.chooseProduct()
        binding.mountingMode = getMountingModeByProduct(binding.productType)
      }
      await this.writeBinding(async () => {
        assertCurrent()
        // 同时验证工作流和 BLE 代次；任一过期即回滚存档，训练门保持关闭。
        await products.repository.save(binding, known?.deviceId, () => {
          assertCurrent()
          connection.activate(binding.mountingMode)
        })
        this.binding = binding
      })
    } catch (error) {
      if (this.isWorkflowCurrent(workflowId)) await this.sensor.disconnect().catch(() => undefined)
      throw error instanceof ProductSelectionRequired ? error : new ProductBindingError(error)
    }
  }

  /** 存档串行完成，忘记或切换不会被已经发出的旧写入覆盖。 */
  private writeBinding(operation: () => Promise<void>): Promise<void> {
    const next = this.bindingWrites.then(operation)
    this.bindingWrites = next.catch(() => undefined)
    return next
  }

  private finishIdle(): void {
    this.operation = 'idle'
    this.reconnectState = 'idle'
    this.attemptNumber = 0
    this.retryIndex = 0
    this.message = null
    this.publish()
  }

  private finishWaitingUser(message: string): void {
    this.operation = 'idle'
    this.reconnectState = 'waiting-user'
    this.message = message
    this.publish()
  }

  private isWorkflowCurrent(workflowId: number): boolean {
    return workflowId === this.workflowVersion
  }

  private publish(): void {
    const snapshot = this.getSnapshot()
    for (const callback of this.listeners) callback(snapshot)
  }
}

/** 将重试序号转换为界面可直接显示的阶段提示。 */
function connectionAttemptMessage(retryIndex: number): string {
  if (retryIndex === 0) return '正在搜索并连接训练设备…'
  if (retryIndex === 1) return '首次连接未成功，正在进行第 1 次重试…'
  if (retryIndex === 2) return '正在进行第 2 次重试…'
  return '正在进行最后一次重试…'
}
