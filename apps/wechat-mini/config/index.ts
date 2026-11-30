import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { defineConfig } from '@tarojs/cli'
import type { Compiler } from 'webpack'

const sharedCore = resolve(__dirname, '../../../src/core')
const sharedData = resolve(__dirname, '../../../src/data')
const sharedTargetReach = resolve(__dirname, '../../../src/games/target-reach')
const sharedTrajectory = resolve(__dirname, '../../../src/games/trajectory-follow')
const sharedRiver = resolve(__dirname, '../../../src/games/river-drift')
const sharedKart = resolve(__dirname, '../../../src/games/kart-racing')
// 小程序版本只读取自己的清单，独立于 APP 发布版本。
const { version } = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { version?: string }
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('小程序版本需要三个数字段。')

// 厂家资料没有指定 BLE UUID，使用自定义透传模块时按服务、通知、写入顺序配置。
const dongJingUuids = process.env.TARO_APP_DONGJING_BLE_UUIDS?.trim()
const [serviceUuid, notifyUuid, writeUuid, ...extraUuids] = dongJingUuids?.split(',').map((value) => value.trim()) ?? []
const bleUuid = /^(?:[0-9a-f]{4}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i
if (dongJingUuids && (extraUuids.length || ![serviceUuid, notifyUuid, writeUuid].every((uuid) => uuid && bleUuid.test(uuid)))) {
  throw new Error('TARO_APP_DONGJING_BLE_UUIDS 需要三个逗号分隔的 UUID，顺序为服务、通知、写入。')
}

type InstantiateEntry = (source: string, entry: string) => string

const wechatEntryOptions = '__wechatEntryOptions'

/** 先创建 Taro 配置，再在入口文件顶层注册，让微信把生命周期关联到对应页面。 */
class WeChatEntryRegistrationPlugin {
  apply(compiler: Compiler): void {
    const name = 'WeChatEntryRegistrationPlugin'
    const { Compilation, sources } = compiler.webpack
    compiler.hooks.thisCompilation.tap(name, (compilation) => {
      // 压缩完成后追加原生调用，保留它在 webpack 回调外的位置。
      compilation.hooks.processAssets.tap({ name, stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE + 1 }, () => {
        for (const entry of compilation.entrypoints.keys()) {
          const asset = compilation.getAsset(`${entry}.js`)
          if (!asset?.source.source().includes(wechatEntryOptions)) continue

          const register = entry === 'app' ? 'App' : 'Page'
          // var 在文件执行前就已声明，放在末尾可以保留开头的严格模式指令。
          compilation.updateAsset(asset.name, new sources.ConcatSource(
            asset.source, `\nvar ${wechatEntryOptions};\n${register}(${wechatEntryOptions});\n`,
          ))
        }
      })
    })
  }
}

export default defineConfig({
  projectName: 'zhiwellcare-wechat-mini',
  designWidth: 750,
  sourceRoot: 'src',
  outputRoot: 'dist',
  framework: 'vue3',
  compiler: 'webpack5',
  // 始终替换为字面量，微信运行时没有 Node 的 process 对象。
  defineConstants: {
    __MINI_BUILD_VERSION__: JSON.stringify(version),
    __MINI_CATALOG_BASE_URL__: JSON.stringify(process.env.TARO_APP_API_BASE ?? ''),
    __MINI_DONGJING_BLE__: JSON.stringify({
      profile: dongJingUuids ? { serviceUuid, notifyUuid, writeUuid } : undefined,
      name: process.env.TARO_APP_DONGJING_BLE_NAME,
    }),
  },
  // 复用 APP 原图，输出稳定的微信包根路径。
  copy: {
    patterns: [{
      from: resolve(__dirname, '../../../src/assets/mall'),
      to: resolve(__dirname, '../dist/assets/mall'),
    }],
    options: {},
  },
  alias: {
    // 微信使用受依赖检查的入口，避免引入 APP 专属模块。
    '@/shared/core': resolve(sharedCore, 'shared.ts'),
    '@/shared/courses': resolve(sharedData, 'courses.ts'),
    '@/shared/mall': resolve(__dirname, '../src/app/MiniMall.ts'),
    '@/shared/mall-catalog': resolve(sharedData, 'mall.catalog.ts'),
    '@/shared/target-replay': resolve(sharedTargetReach, 'replay/TargetReachReplayTimeline.ts'),
    '@/shared/target-viewport': resolve(sharedTargetReach, 'TargetReachViewportMapper.ts'),
    '@/shared/target-controller': resolve(sharedTargetReach, 'TargetReachController.ts'),
    '@/shared/target-config': resolve(sharedTargetReach, 'TargetReachGameConfig.ts'),
    '@/shared/target-result': resolve(sharedTargetReach, 'TargetReachResultPresentation.ts'),
    '@/shared/trajectory': resolve(sharedTrajectory, 'shared.ts'),
    '@/shared/river': resolve(sharedRiver, 'shared.ts'),
    '@/shared/kart': resolve(sharedKart, 'shared.ts'),
  },
  mini: {
    // 外部文件不在小程序的 src 目录内，需明确交给 Taro 编译。
    compile: { include: [sharedCore, sharedData, sharedTargetReach, sharedTrajectory, sharedRiver, sharedKart] },
    webpackChain(chain) {
      chain.plugin('miniPlugin').tap(([options, ...rest]) => {
        const loaderMeta = options.loaderMeta ?? {}
        const previous = loaderMeta.modifyInstantiate as InstantiateEntry | undefined
        loaderMeta.modifyInstantiate = (source: string, entry: string) => {
          const configured = previous?.(source, entry) ?? source
          if (entry !== 'app' && entry !== 'page') return configured

          // Taro 仍负责创建配置，webpack 插件使用同一文件中的变量交给微信。
          return configured.replace(/^var inst = (?:App|Page)\((.+)\)$/m, `var inst = (${wechatEntryOptions} = $1)`)
        }
        options.loaderMeta = loaderMeta
        return [options, ...rest]
      })
      chain.plugin('wechatEntryRegistration').use(WeChatEntryRegistrationPlugin)
    },
  },
})
