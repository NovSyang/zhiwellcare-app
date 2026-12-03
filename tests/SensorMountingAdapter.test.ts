import { describe, expect, it } from 'vitest'
import type { SensorFrame } from '../src/core/sensor/SensorFrame'
import { adaptBsBt91Mounting } from '../src/core/sensor/SensorMountingAdapter'

type Angles = [number, number, number]
type Quaternion = [number, number, number, number]
const flipY: Quaternion = [0, 0, 1, 0]

function frame([angleX, angleY, angleZ]: Angles): SensorFrame {
  return { angleX, angleY, angleZ, accX: 1, accY: 2, accZ: 3, gyroX: 4, gyroY: 5, gyroZ: 6, timestamp: 123 }
}

/** 用四元数独立计算两种安装方式的姿态关系，避免复用被测的矩阵公式。 */
function quaternion(x: number, y: number, z: number): Quaternion {
  const halfRadians = Math.PI / 360
  return multiply(
    multiply([Math.cos(z * halfRadians), 0, 0, Math.sin(z * halfRadians)], [Math.cos(y * halfRadians), 0, Math.sin(y * halfRadians), 0]),
    [Math.cos(x * halfRadians), Math.sin(x * halfRadians), 0, 0],
  )
}

function multiply([w, x, y, z]: Quaternion, [a, b, c, d]: Quaternion): Quaternion {
  return [w * a - x * b - y * c - z * d, w * b + x * a + y * d - z * c,
    w * c - x * d + y * a + z * b, w * d + x * c - y * b + z * a]
}

function expectSameRotation(actual: Quaternion, reference: Quaternion) {
  expect(Math.hypot(...actual)).toBeCloseTo(1, 10)
  // q 和 -q 描述同一个三维姿态。
  const dot = actual.reduce((sum, value, index) => sum + value * reference[index], 0)
  expect(Math.abs(dot)).toBeCloseTo(1, 10)
}

describe('BS-BT91 安装方向适配', () => {
  it('正面朝上保持原帧，背面水平姿态转换到正面水平姿态', () => {
    // Rz(-180) Rx(-180) 等价于设备绕局部 Y 轴翻转 180°。
    const raw = Object.freeze(frame([-180, 0, -180]))
    expect(adaptBsBt91Mounting(raw, 'front-up')).toBe(raw)
    expect(adaptBsBt91Mounting(raw, 'back-up')).toEqual({
      timestamp: 123, angleX: expect.closeTo(0), angleY: 0, angleZ: expect.closeTo(0),
      accX: -1, accY: 2, accZ: -3, gyroX: -4, gyroY: 5, gyroZ: -6,
      stabilizeCardinalInput: true,
    })
    expect(raw).toEqual(frame([-180, 0, -180]))
  })

  it.each([0, 1, 2])('局部轴 %s 使用正交、无镜像的换基', (axis) => {
    const vectors = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
    const [x, y, z] = vectors[axis]
    const adjusted = adaptBsBt91Mounting({ ...frame([0, 0, 0]), accX: x, accY: y, accZ: z }, 'back-up')!
    expect([adjusted.accX || 0, adjusted.accY, adjusted.accZ || 0]).toEqual([x ? -x : 0, y, z ? -z : 0])
    // 三列两两正交、长度为 1，两个轴反向使行列式为 (-1)×1×(-1)=+1。
    expect(Math.hypot(adjusted.accX, adjusted.accY, adjusted.accZ)).toBe(1)
  })

  const poses: Angles[] = [
    [0, 0, 0], [20, 0, 0], [-20, 0, 0], [0, 15, 0], [0, -15, 0], [0, 0, 30], [0, 0, -30],
    [32, -27, 0], [-42, 53, 118], [11, 89.99, -70], [-22, -89.99, 140], [25, 90, -60], [-60, -90, -40],
    [-179.99, -40, 179.99], [179.99, 37, -179.99],
  ]
  it.each(poses)('姿态 (%s, %s, %s) 保持旋转等价且可以往返', (x, y, z) => {
    const raw = frame([x, y, z])
    const adjusted = adaptBsBt91Mounting(raw, 'back-up')!
    const restored = adaptBsBt91Mounting(adjusted, 'back-up')!
    const original = quaternion(x, y, z)
    expect(adjusted.angleX).toBeGreaterThanOrEqual(-180)
    expect(adjusted.angleX).toBeLessThan(180)
    expect(Math.abs(adjusted.angleY)).toBeLessThanOrEqual(90)
    expectSameRotation(quaternion(adjusted.angleX, adjusted.angleY, adjusted.angleZ), multiply(original, flipY))
    expectSameRotation(quaternion(restored.angleX, restored.angleY, restored.angleZ), original)
  })

  it('丢弃含非有限数据的帧', () => {
    expect(adaptBsBt91Mounting({ ...frame([0, 0, 0]), angleX: NaN }, 'back-up')).toBeNull()
    expect(adaptBsBt91Mounting({ ...frame([0, 0, 0]), accZ: Infinity }, 'front-up')).toBeNull()
  })
})
