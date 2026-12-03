import type { GameInput } from '../game-input/GameInput'
import type { SensorFrame } from '../sensor/SensorFrame'
import type { MotionConfig } from './MotionConfig'
import { defaultMotionConfig } from './MotionConfig'
import { CardinalInputStabilizer } from './CardinalInputStabilizer'

export interface CalibrationSnapshot {
  active: boolean
  progress: number
  calibrated: boolean
  zeroAngleX: number
  zeroAngleY: number
}

/** 以中心零点为基准的角度，用于统一 ROM 标定与游戏输入的方向关系。 */
export interface RelativeMotion {
  relativeAngleX: number
  relativeAngleY: number
  horizontalDeg: number
  verticalDeg: number
}

export class MotionProcessor {
  private config: MotionConfig
  private zeroAngleX = 0
  private zeroAngleY = 0
  private calibrated = false
  private readonly cardinalInput = new CardinalInputStabilizer()
  // 配置更新可能重新处理最近一帧，方向状态只随新帧推进。
  private lastStabilized?: { frame: SensorFrame; x: number; y: number }

  private calibrationActive = false
  private calibrationStartedAt = 0
  private calibrationDurationMs = 1000
  private calibrationSamplesX: number[] = []
  private calibrationSamplesY: number[] = []

  constructor(config: MotionConfig = defaultMotionConfig) {
    this.config = copyMotionConfig(config)
  }

  updateConfig(config: MotionConfig): void {
    this.config = copyMotionConfig(config)
  }

  /** 返回配置副本，避免调用方意外改写处理器内部状态。 */
  getConfig(): MotionConfig {
    return copyMotionConfig(this.config)
  }

  /** 将原始姿态转换为项目统一的前后左右相对运动。 */
  getRelativeMotion(frame: SensorFrame): RelativeMotion {
    const { angleX, angleY } = getControlAngles(frame)
    const relativeAngleX = angleX - this.zeroAngleX
    const horizontalDelta = angleY - this.zeroAngleY
    // 航向跨过零度时，按离中心最近的方向计算本次挥腕角度。
    const relativeAngleY = frame.trainingAngles ? shortestAngle(horizontalDelta) : horizontalDelta
    return {
      relativeAngleX,
      relativeAngleY,
      // 实机数据确认：AngleY 控制左右，-AngleX 控制前后。
      horizontalDeg: relativeAngleY,
      verticalDeg: -relativeAngleX,
    }
  }

  startCalibration(durationMs = 1000): void {
    this.resetCardinalInput()
    this.calibrationActive = true
    this.calibrationStartedAt = 0
    this.calibrationDurationMs = Math.max(300, durationMs)
    this.calibrationSamplesX = []
    this.calibrationSamplesY = []
    this.calibrated = false
  }

  resetCalibration(): void {
    this.resetCardinalInput()
    this.calibrationActive = false
    this.calibrated = false
    this.zeroAngleX = 0
    this.zeroAngleY = 0
    this.calibrationSamplesX = []
    this.calibrationSamplesY = []
  }

  getCalibrationSnapshot(now = Date.now()): CalibrationSnapshot {
    const elapsed = this.calibrationStartedAt > 0 ? now - this.calibrationStartedAt : 0
    return {
      active: this.calibrationActive,
      progress: this.calibrationActive
        ? Math.min(1, elapsed / this.calibrationDurationMs)
        : this.calibrated
          ? 1
          : 0,
      calibrated: this.calibrated,
      zeroAngleX: this.zeroAngleX,
      zeroAngleY: this.zeroAngleY,
    }
  }

  process(frame: SensorFrame, connected: boolean): GameInput {
    this.consumeCalibration(frame)

    if (!this.calibrated) {
      return {
        x: 0,
        y: 0,
        connected,
        calibrated: false,
        timestamp: frame.timestamp,
      }
    }

    const motion = this.getRelativeMotion(frame)
    // ROM 继续读取实际相对角度，游戏和实时轨迹共享校正后的输入。
    let { horizontalDeg, verticalDeg } = motion
    if (connected && frame.stabilizeCardinalInput) {
      const input = this.lastStabilized?.frame === frame
        ? this.lastStabilized : { frame, ...this.cardinalInput.apply(horizontalDeg, verticalDeg) }
      this.lastStabilized = input
      horizontalDeg = input.x
      verticalDeg = input.y
    } else if (this.lastStabilized) this.resetCardinalInput()

    return {
      x: this.normalizeSigned(
        horizontalDeg,
        this.config.horizontalDeadZone,
        this.config.range.leftMax,
        this.config.range.rightMax,
      ),
      y: this.normalizeSigned(
        verticalDeg,
        this.config.verticalDeadZone,
        this.config.range.backwardMax,
        this.config.range.forwardMax,
      ),
      connected,
      calibrated: true,
      timestamp: frame.timestamp,
    }
  }

  /** 开始新的中心校准或离开背面安装输入时，不沿用上一个动作的方向。 */
  private resetCardinalInput(): void {
    this.cardinalInput.reset()
    this.lastStabilized = undefined
  }

  private consumeCalibration(frame: SensorFrame): void {
    if (!this.calibrationActive) return

    if (this.calibrationStartedAt === 0) {
      this.calibrationStartedAt = frame.timestamp
    }

    const { angleX, angleY } = getControlAngles(frame)
    const firstAngleY = this.calibrationSamplesY[0]
    // 水平校准样本以首帧为基准展开，避免 359° 和 1° 平均成 180°。
    const sampleAngleY = frame.trainingAngles && firstAngleY !== undefined
      ? firstAngleY + shortestAngle(angleY - firstAngleY) : angleY
    this.calibrationSamplesX.push(angleX)
    this.calibrationSamplesY.push(sampleAngleY)

    const elapsed = frame.timestamp - this.calibrationStartedAt
    if (elapsed < this.calibrationDurationMs) return

    if (this.calibrationSamplesX.length < 5) return

    this.zeroAngleX = average(this.calibrationSamplesX)
    this.zeroAngleY = average(this.calibrationSamplesY)
    this.calibrated = true
    this.calibrationActive = false
  }

  private normalizeSigned(
    value: number,
    deadZone: number,
    negativeMax: number,
    positiveMax: number,
  ): number {
    const magnitude = Math.abs(value)
    if (magnitude <= deadZone) return 0

    const sign = Math.sign(value)
    const max = sign < 0 ? negativeMax : positiveMax
    const effectiveRange = Math.max(0.001, max - deadZone)
    const effectiveValue = magnitude - deadZone
    return clamp(sign * (effectiveValue / effectiveRange), -1, 1)
  }
}

/** 设备自带方向角时，转换成现有校准使用的 X/Y 符号。 */
function getControlAngles(frame: SensorFrame): Pick<SensorFrame, 'angleX' | 'angleY'> {
  const angles = frame.trainingAngles
  return angles ? { angleX: -angles.verticalDeg, angleY: angles.horizontalDeg } : frame
}

/** 用最近的等价角度表示差值。 */
function shortestAngle(degrees: number): number {
  return degrees - 360 * Math.round(degrees / 360)
}

function average(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/** 运动配置只有一层范围对象，复制后各平台都可安全修改副本。 */
function copyMotionConfig(config: MotionConfig): MotionConfig {
  return { ...config, range: { ...config.range } }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}
