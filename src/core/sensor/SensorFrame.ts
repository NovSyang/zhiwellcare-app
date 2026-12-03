export interface SensorFrame {
  accX: number
  accY: number
  accZ: number

  gyroX: number
  gyroY: number
  gyroZ: number

  angleX: number
  angleY: number
  angleZ: number

  /** 设备提供的训练方向角。水平分量可以跨过 0°/360°，原始姿态仍在 angleX/Y/Z。 */
  trainingAngles?: { horizontalDeg: number; verticalDeg: number }
  /** 背面朝上的训练输入在中心校准后抑制单轴动作串轴。 */
  stabilizeCardinalInput?: boolean
  timestamp: number
}
