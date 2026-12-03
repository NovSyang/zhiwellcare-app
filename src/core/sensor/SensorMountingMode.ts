/** BS-BT91 两种水平安装方式，以实际朝上的外壳面区分。 */
export type SensorMountingMode = 'front-up' | 'back-up'

export const DEFAULT_SENSOR_MOUNTING_MODE: SensorMountingMode = 'front-up'

/** 旧绑定和无法识别的方向沿用原来的正面朝上。 */
export function normalizeMountingMode(value: unknown): SensorMountingMode {
  return value === 'back-up' ? 'back-up' : DEFAULT_SENSOR_MOUNTING_MODE
}
