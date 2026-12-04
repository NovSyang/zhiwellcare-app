<script setup lang="ts">
import { ref } from 'vue'
import { SENSOR_PRODUCT_OPTIONS, type SensorProductType } from '@/shared/core'

defineProps<{ submitting: boolean }>()
const emit = defineEmits<{ confirm: [productType: SensorProductType]; cancel: [] }>()
// 首次绑定需要主动选中一个型号，避免把默认选项误存为真实设备。
const selected = ref<SensorProductType>()
</script>

<template>
  <view class="mini-sensor-product-picker">
    <text class="mini-card-title">选择设备型号</text>
    <text class="mini-description">蓝牙已连接。请选择你正在使用的设备型号。</text>
    <!-- 型号只在点击确定后提交，选项本身只更新高亮。 -->
    <view class="mini-sensor-product-row">
      <button v-for="option in SENSOR_PRODUCT_OPTIONS" :key="option.productType"
        class="mini-sensor-product-button mini-sensor-product-option"
        :class="{ 'mini-sensor-product-selected': selected === option.productType }"
        :aria-pressed="selected === option.productType" :disabled="submitting"
        hover-class="mini-sensor-product-pressed" :hover-start-time="0" :hover-stay-time="100"
        @tap="selected = option.productType">
        <text>{{ option.label }}</text>
      </button>
    </view>
    <view class="mini-sensor-product-row">
      <button class="mini-sensor-product-button" :disabled="submitting"
        hover-class="mini-sensor-product-pressed" :hover-start-time="0" :hover-stay-time="100"
        @tap="emit('cancel')"><text>取消</text></button>
      <button class="mini-sensor-product-button mini-sensor-product-confirm" :disabled="!selected || submitting"
        hover-class="mini-sensor-product-pressed" :hover-start-time="0" :hover-stay-time="100"
        @tap="selected && emit('confirm', selected)"><text>{{ submitting ? '正在绑定…' : '确定' }}</text></button>
    </view>
  </view>
</template>

<style>
/* 弹窗标题与说明居中，型号和操作按等宽列排布。 */
.mini-sensor-product-picker { text-align: center; }
.mini-sensor-product-row { display: flex; gap: 16px; margin-top: 24px; }
.mini-sensor-product-button {
  box-sizing: border-box;
  display: flex;
  flex: 1 1 0;
  align-items: center;
  justify-content: center;
  min-width: 0;
  min-height: 84px;
  margin: 0;
  padding: 14px 12px;
  border: 2px solid var(--c-line);
  border-radius: 16px;
  background: var(--c-bg-3);
  color: var(--c-primary);
  font-size: 27px;
  line-height: 1.35;
  text-align: center;
  white-space: normal;
}
.mini-sensor-product-button::after { border: 0; }
.mini-sensor-product-option { min-height: 100px; }
.mini-sensor-product-selected {
  border-color: var(--c-primary);
  background: var(--c-primary-soft);
  color: var(--c-primary-dark);
  font-weight: 700;
}
.mini-sensor-product-confirm { border-color: transparent; background: var(--grad-button); color: #fff; }
.mini-sensor-product-button[disabled] { opacity: 0.5; }
/* 微信原生 hover-class 在手指按下时显示此状态，与持续的选中样式区分。 */
.mini-sensor-product-pressed { opacity: 0.78; transform: scale(0.97); }
</style>
