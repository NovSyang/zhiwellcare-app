import type { SensorMountingMode } from './SensorMountingMode'

/** 型号映射统一维护在此处，页面只读取中文名称。 */
const products = {
  'wudeng-wrist-trainer': { label: '不倒翁手腕训练仪', mode: 'front-up' },
  'fingerboard-wrist-trainer': { label: '分指板手腕训练仪', mode: 'back-up' },
} as const satisfies Record<string, { label: string; mode: SensorMountingMode }>

export type SensorProductType = keyof typeof products
export type SensorProtocol = 'bs-bt91' | 'dongjing'

export const SENSOR_PRODUCT_OPTIONS = (Object.keys(products) as SensorProductType[])
  .map((productType) => ({ productType, label: products[productType].label }))

/** 未知型号没有默认值，必须由用户确认。 */
export function isSensorProductType(value: unknown): value is SensorProductType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(products, value)
}

export function getMountingModeByProduct(productType: SensorProductType): SensorMountingMode {
  if (!isSensorProductType(productType)) throw new Error('请选择有效的设备型号。')
  return products[productType].mode
}

export function getSensorProductLabel(productType: SensorProductType | undefined): string | undefined {
  return productType === undefined ? undefined : products[productType]?.label
}
