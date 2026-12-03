import { describe, expect, it } from 'vitest'
import { MotionProcessor } from '../src/core/motion/MotionProcessor'
import type { SensorFrame } from '../src/core/sensor/SensorFrame'
import { adaptBsBt91Mounting } from '../src/core/sensor/SensorMountingAdapter'

function frame(angleX: number, angleY: number, timestamp: number): SensorFrame {
  return {
    accX: 0, accY: 0, accZ: 1,
    gyroX: 0, gyroY: 0, gyroZ: 0,
    angleX, angleY, angleZ: 0,
    timestamp,
  }
}

describe('MotionProcessor', () => {
  it('完成零点校准后，向右为 X+，向前为 Y+', () => {
    const processor = new MotionProcessor()
    processor.startCalibration(300)
    processor.process(frame(-3, -2, 1000), true)
    processor.process(frame(-3, -2, 1150), true)
    processor.process(frame(-3, -2, 1200), true)
    processor.process(frame(-3, -2, 1250), true)
    processor.process(frame(-3, -2, 1300), true)

    const right = processor.process(frame(-3, 8, 1320), true)
    const forward = processor.process(frame(-13, -2, 1340), true)

    expect(right.calibrated).toBe(true)
    expect(right.x).toBeGreaterThan(0)
    expect(forward.y).toBeGreaterThan(0)
  })

  it('公开相对运动映射与 GameInput 方向保持一致', () => {
    const processor = new MotionProcessor()
    processor.startCalibration(300)
    processor.process(frame(0, 0, 1000), true)
    processor.process(frame(0, 0, 1300), true)

    const right = processor.getRelativeMotion(frame(0, 10, 1320))
    const forward = processor.getRelativeMotion(frame(-10, 0, 1340))

    expect(right.horizontalDeg).toBe(10)
    expect(forward.verticalDeg).toBe(10)
  })

  it('训练方向角跨过零度时，中心校准和相对差值都走最短角距', () => {
    const processor = new MotionProcessor()
    // 模拟 DongJing 静止时在 0° 两侧抖动，原始欧拉角用于调试。
    const sample = (heading: number, timestamp: number): SensorFrame => ({
      ...frame(113, 2, timestamp), angleZ: heading,
      trainingAngles: { horizontalDeg: -heading, verticalDeg: -2 },
    })
    processor.startCalibration(300)
    for (const [i, heading] of [359, 0, 1, 359, 1].entries()) {
      processor.process(sample(heading, 1_000 + i * 75), true)
    }
    expect(processor.process(sample(0, 1_320), true)).toMatchObject({ calibrated: true, x: 0, y: 0 })
    expect(processor.getRelativeMotion(sample(355, 1_340)).horizontalDeg).toBe(5)
    expect(processor.getRelativeMotion(sample(5, 1_360)).horizontalDeg).toBe(-5)
  })
})

describe('BS-BT91 背面朝上的游戏输入', () => {
  /** 只保留去标识化的姿态和相对时间，覆盖实测左移跨界、保持和回中。 */
  function backUp(roll: number, pitch: number, yaw: number, timestamp: number): SensorFrame {
    return adaptBsBt91Mounting({ ...frame(roll, pitch, timestamp), accZ: -0.98, angleZ: yaw }, 'back-up')!
  }

  it('保留实测主轴幅度，并消除左移及回中尾段的后移指令', () => {
    const processor = new MotionProcessor()
    processor.startCalibration()
    for (let i = 0; i <= 5; i += 1) processor.process(backUp(-177.63, 5.23, 100.78, 1000 + i * 200), true)
    const outward = backUp(173.80, 29.48, 98.23, 3500)
    const hold = backUp(166.28, 40.90, 95.42, 5000)
    const returning = backUp(173.00, 16.65, 100.45, 7800)
    const tail = backUp(176.00, 4.63, 100.25, 9100)
    const overshoot = backUp(176.04, 4.03, 100.25, 9400)
    const center = backUp(-177.52, 5.37, 100.59, 11000)
    expect(processor.process(outward, true)).toMatchObject({ x: -1, y: 0 })
    expect(processor.process(hold, true)).toMatchObject({ x: -1, y: 0 })
    // 游戏输入去除伴随偏转，活动范围仍能读取完整的校准后实测角度。
    expect(processor.getRelativeMotion(hold).verticalDeg).toBeCloseTo(-16.09)
    expect(processor.process(returning, true).y).toBe(0)
    expect(processor.process(tail, true)).toMatchObject({ x: 0, y: 0 })
    expect(processor.process(overshoot, true)).toMatchObject({ x: 0, y: 0 })
    expect(processor.process(center, true)).toMatchObject({ x: 0, y: 0 })
    expect(processor.process(center, true)).toMatchObject({ x: 0, y: 0 })
  })

  it('保留四个主动斜向，并允许单向回中过程中出现新的垂直动作', () => {
    const processor = new MotionProcessor()
    let timestamp = 1000
    const send = (x: number, y: number) => processor.process({
      ...frame(-y, x, timestamp += 250), stabilizeCardinalInput: true,
    }, true)
    processor.startCalibration()
    for (let i = 0; i < 5; i += 1) send(0, 0)
    for (const [horizontal, vertical] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const input = send(horizontal * 12, vertical * 12)
      expect(input.x).toBeCloseTo(horizontal * 11.5 / 19.5)
      expect(input.y).toBeCloseTo(vertical * 11.5 / 19.5)
      send(0, 0)
    }
    expect(send(-16, -6).y).toBe(0)
    expect(send(-8, -5).y).toBe(0)
    expect(send(-3, -4).y).toBe(0)
    expect(send(0, -8).y).toBeLessThan(0)
  })

  it('旧的正面安装仍使用实际双轴输入', () => {
    const processor = new MotionProcessor()
    processor.startCalibration()
    for (let i = 0; i <= 5; i += 1) processor.process(frame(0, 0, 1000 + i * 200), true)
    expect(processor.process(frame(16, -35, 2100), true)).toMatchObject({ x: -1, y: expect.closeTo(-0.795, 2) })
  })
})
