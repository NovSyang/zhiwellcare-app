/** 背面朝上记录里，主动作最强时的伴随偏转低于主轴的一半。 */
const SECONDARY_RATIO = 0.5
const CENTER_DEG = 1
const ENGAGE_DEG = 6
const RETURN_RATIO = 0.85
const NEW_MOVEMENT_DEG = 2

interface DirectionalSweep {
  horizontal: boolean
  sign: number
  peak: number
  crossPeak: number
  returnCrossLow?: number
}

/** 抑制单轴动作的串轴及回中尾段，同时保留主动伸向斜角的输入。 */
export class CardinalInputStabilizer {
  private sweep?: DirectionalSweep

  reset(): void {
    this.sweep = undefined
  }

  apply(x: number, y: number): { x: number; y: number } {
    const horizontal = Math.abs(x) >= Math.abs(y)
    const primary = horizontal ? x : y
    const secondary = horizontal ? y : x
    const magnitude = Math.abs(primary)
    const cross = Math.abs(secondary)

    if (magnitude <= CENTER_DEG) this.reset()
    const sweep = this.sweep
    if (sweep) {
      const along = (sweep.horizontal ? x : y) * sweep.sign
      const across = Math.abs(sweep.horizontal ? y : x)
      // 主轴在回落、伴随轴也未明显增长时，沿用原方向直到回中。
      // 回中时允许主轴轻微越过零点。伴随轴明显增长或主轴反向时则恢复双轴输入。
      const crossCeiling = (sweep.returnCrossLow ?? sweep.crossPeak) + NEW_MOVEMENT_DEG
      if (along >= -NEW_MOVEMENT_DEG && along <= sweep.peak * RETURN_RATIO && across <= crossCeiling) {
        sweep.returnCrossLow = Math.min(sweep.returnCrossLow ?? across, across)
        const returning = sweep.sign * Math.max(0, along)
        return sweep.horizontal ? { x: returning, y: 0 } : { x: 0, y: returning }
      }
    }

    // 主轴相反、明显出现新分量或启动新动作时，重新识别方向。
    if (magnitude >= ENGAGE_DEG && cross <= magnitude * SECONDARY_RATIO) {
      const sign = Math.sign(primary)
      const sameDirection = sweep?.horizontal === horizontal && sweep.sign === sign && sweep.returnCrossLow === undefined
      this.sweep = {
        horizontal,
        sign,
        peak: sameDirection ? Math.max(sweep.peak, magnitude) : magnitude,
        crossPeak: sameDirection ? Math.max(sweep.crossPeak, cross) : cross,
      }
    } else this.reset()

    // 越接近等幅斜向，保留越多的次轴输入。等幅斜向保持原幅度。
    const corrected = Math.sign(secondary) * Math.max(0, (cross - magnitude * SECONDARY_RATIO) / (1 - SECONDARY_RATIO))
    return horizontal ? { x, y: corrected } : { x: corrected, y }
  }
}
