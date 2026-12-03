<script setup lang="ts">
import type { SensorMountingMode } from '@/shared/core'

defineProps<{ modelValue: SensorMountingMode; disabled: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [mode: SensorMountingMode] }>()

// 通过实际可见的外壳颜色区分两种安装方式，避免依赖广播名称。
const modes = [
  { value: 'front-up', label: '橙色正面朝上' },
  { value: 'back-up', label: '黑色背面朝上' },
] as const
</script>

<template>
  <view>
    <text class="mini-description">新绑定 BS-BT91 的安装方向</text>
    <view class="mini-mounting-options">
      <button v-for="mode in modes" :key="mode.value" class="mini-mounting-option"
        :class="{ 'mini-mounting-option--selected': modelValue === mode.value }"
        :aria-pressed="modelValue === mode.value" :disabled="disabled" @tap="emit('update:modelValue', mode.value)">
        {{ mode.label }}{{ modelValue === mode.value ? ' ✓' : '' }}
      </button>
    </view>
  </view>
</template>

<style scoped>
/* 两个入口共用同一组紧凑按钮，使用 APP 配色中的主题蓝。 */
.mini-mounting-options {
  display: flex;
  gap: 16px;
}

.mini-mounting-option {
  flex: 1;
  margin: 8px 0 0;
  padding: 0 12px;
  border: 1px solid var(--c-line);
  border-radius: 16px;
  background: var(--c-bg-3);
  color: var(--c-primary);
  font-size: 26px;
  line-height: 72px;
}

.mini-mounting-option--selected {
  color: var(--c-primary-dark);
  border-color: var(--c-primary);
  background: var(--c-primary-soft);
}

.mini-mounting-option::after { border: 0; }
.mini-mounting-option[disabled] { opacity: 0.56; }
</style>
