import type { SensorFrame } from './SensorFrame'
import type { SensorMountingMode } from './SensorMountingMode'

const DEG_TO_RAD = Math.PI / 180
// 协议每格约 0.0055°。在半格以内按俯仰奇点处理，避免浮点误差放大。
const PITCH_SINGULARITY = Math.PI / 65536

/** 把黑色面朝上的 BS-BT91 帧统一到橙色面朝上的训练坐标。 */
export function adaptBsBt91Mounting(frame: SensorFrame, mode: SensorMountingMode): SensorFrame | null {
  const { angleX, angleY, angleZ, accX, accY, accZ, gyroX, gyroY, gyroZ } = frame
  if (![angleX, angleY, angleZ, accX, accY, accZ, gyroX, gyroY, gyroZ].every(Number.isFinite)) return null
  if (mode === 'front-up') return frame

  const x = angleX * DEG_TO_RAD
  const y = angleY * DEG_TO_RAD
  const z = angleZ * DEG_TO_RAD
  const sx = Math.sin(x), cx = Math.cos(x)
  const sy = Math.sin(y), cy = Math.cos(y)
  const sz = Math.sin(z), cz = Math.cos(z)

  // 厂家按右手系 Z-Y-X 描述机体姿态。世界坐标不变，R = Rz Ry Rx 右乘 Ry(π)。
  // 右乘使 R 的第 1、3 列变号。这里只计算还原欧拉角所需的矩阵元素。
  const r11 = -cz * cy
  const r12 = cz * sy * sx - sz * cx
  const r21 = -sz * cy
  const r22 = sz * sy * sx + cz * cx
  const r31 = sy
  const r32 = cy * sx
  const r33 = -cy * cx
  const pitchCos = Math.hypot(r11, r21)
  // 俯仰 ±90° 时滚转与航向耦合，约定滚转为零，用第二列恢复等效航向。
  const atPitchLimit = pitchCos < PITCH_SINGULARITY
  const roll = atPitchLimit ? 0 : Math.atan2(r32, r33)
  const pitch = Math.atan2(-r31, pitchCos)
  const yaw = atPitchLimit ? Math.atan2(-r12, r22) : Math.atan2(r21, r11)

  // 局部加速度和角速度直接换基。保留时间戳和原始帧供诊断。
  return {
    ...frame,
    accX: -accX, accZ: -accZ,
    gyroX: -gyroX, gyroZ: -gyroZ,
    angleX: toDegrees(roll),
    angleY: toDegrees(pitch),
    angleZ: toDegrees(yaw),
    // 真机记录显示背面安装时单方向挥腕也可能伴随较大的次轴偏转。
    stabilizeCardinalInput: true,
  }
}

/** 和 0x61 的有符号角度范围对齐，并消除负零。 */
function toDegrees(radians: number): number {
  const degrees = radians / DEG_TO_RAD
  return degrees >= 180 ? degrees - 360 : degrees || 0
}
