import { describe, expect, it } from 'vitest'
import { findGoodsById, mallGoods } from '../apps/wechat-mini/src/app/MiniMall'
import { mallGoodsCatalog } from '../src/data/mall.catalog'

describe('小程序商城演示目录', () => {
  it('列表和详情共用小程序价格并保留 APP 的原商品', () => {
    const id = 'wrist-wobble-trainer'
    const original = mallGoodsCatalog.find((goods) => goods.id === id)!
    const listItem = mallGoods.find((goods) => goods.id === id)
    expect(findGoodsById(id)).toBe(listItem)
    expect(listItem).toMatchObject({
      id, name: '不倒翁手腕训练仪', category: original.category,
      price: 680, priceUnit: '台', coverImage: '/assets/mall/wrist-motion-home-trainer.jpg',
    })
    expect(listItem?.detail?.join(' ')).toContain('不发起真实订单、支付')
    expect(listItem?.detail?.join(' ')).not.toContain(original.name)
    expect(original).toMatchObject({ name: '腕动游戏居家训练仪', price: 458, priceUnit: '台' })
  })

  it('其它商品仍沿用共享目录数据，只映射已有包内图片', () => {
    for (const product of mallGoodsCatalog.filter(({ id }) => id !== 'wrist-wobble-trainer')) {
      const mini = findGoodsById(product.id)
      expect(mini).toEqual({ ...product, ...(mini?.coverImage ? { coverImage: mini.coverImage } : {}) })
    }
  })
})
