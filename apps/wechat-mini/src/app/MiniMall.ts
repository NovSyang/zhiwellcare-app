import { mallGoodsCatalog, type Goods } from '../../../../src/data/mall.catalog'

export { mallCategories } from '../../../../src/data/mall.catalog'
export type { Goods } from '../../../../src/data/mall.catalog'

// 包根绝对路径在训练小程序的主包和内容分包中含义一致。
const miniImages: Partial<Record<string, string>> = {
  'wrist-wobble-trainer': '/assets/mall/wrist-motion-home-trainer.jpg',
  'adult-finger-separator-board': '/assets/mall/adult-finger-separator-board.jpg',
  'head-massager': '/assets/mall/head-massager.jpg',
}

export const mallGoods: Goods[] = mallGoodsCatalog.map((product) => {
  const coverImage = miniImages[product.id]
  if (product.id === 'wrist-wobble-trainer') {
    // 小程序单独覆盖演示商品，共享目录与图片继续供 APP 使用。
    const name = '不倒翁手腕训练仪'
    const localize = (text: string) => text.replace(product.name, name).replace('APP', '小程序')
    return {
      ...product, coverImage, name, price: 680,
      summary: localize(product.summary),
      detail: product.detail?.map(localize),
      disclaimer: product.disclaimer && localize(product.disclaimer),
    }
  }
  return coverImage ? { ...product, coverImage } : product
})

export function findGoodsById(id: string): Goods | undefined {
  return mallGoods.find((product) => product.id === id)
}
