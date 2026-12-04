import { createHash } from 'node:crypto'
import { posix, resolve } from 'node:path'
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
const webpackChunkGlobal = 'zhiwellcareMiniChunks'
const sharedScripts = ['common', 'vendors', 'taro', 'runtime']

/** 应用和页面先加载同一版共享模块，再在入口文件顶层注册微信生命周期。 */
class WeChatEntryRegistrationPlugin {
  apply(compiler: Compiler): void {
    const name = 'WeChatEntryRegistrationPlugin'
    const { Compilation, sources } = compiler.webpack
    compiler.hooks.thisCompilation.tap(name, (compilation) => {
      // 压缩完成后追加原生调用，保留它在 webpack 回调外的位置。
      compilation.hooks.processAssets.tap({ name, stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE + 1 }, () => {
        const chunkGlobal = JSON.stringify(webpackChunkGlobal)
        const chunks = compilation.getAssets().filter(({ name, source }) =>
          name.endsWith('.js') && source.source().toString().includes(chunkGlobal))
        const names = chunks.map(({ name }) => name).sort()
        const hash = createHash('sha256')
        for (const name of names) hash.update(name).update(compilation.getAsset(name)!.source.source())
        const revision = hash.digest('hex').slice(0, 12)
        const currentGlobal = JSON.stringify(`${webpackChunkGlobal}_${revision}`)
        // 路径和模块队列同时区分构建，旧缓存即使声明了同名 chunk ID 也不会参与当前注册。
        for (const { name, source } of chunks) {
          compilation.updateAsset(name, new sources.RawSource(source.source().toString().replaceAll(chunkGlobal, currentGlobal)))
        }

        const filenames = sharedScripts.map((name) => {
          const original = `${name}.js`
          if (!compilation.getAsset(original)) throw new Error(`微信小程序缺少共享脚本 ${original}`)
          const filename = `${name}.${revision}.js`
          compilation.renameAsset(original, filename)
          return filename
        })

        for (const entry of compilation.entrypoints.keys()) {
          const asset = compilation.getAsset(`${entry}.js`)
          if (!asset?.source.source().includes(wechatEntryOptions)) continue

          const register = entry === 'app' ? 'App' : 'Page'
          const sharedImports = filenames.map((filename) => {
            const path = posix.relative(posix.dirname(entry), filename)
            return `require(${JSON.stringify(path.startsWith('.') ? path : `./${path}`)});`
          }).join('')
          const source = asset.source.source().toString()
            // App 的固定路径由 Taro 自动添加，统一换成本次构建的文件名。
            .replace(/\brequire\(["']\.\/(?:common|vendors|taro|runtime)(?:\.js)?["']\)[,;]\s*/g, '')
            .replace(/^(?:"use strict";)?/, (directive) => `${directive}${sharedImports}`)
          // var 在文件执行前声明，原生注册仍然处于 Webpack 回调之外。
          compilation.updateAsset(asset.name, new sources.ConcatSource(
            source, `\nvar ${wechatEntryOptions};\n${register}(${wechatEntryOptions});\n`,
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
    // 在小程序配置中跳过 Taro 的开工前清空，构建期间继续提供上一轮完整产物。
    output: { clean: false },
    // 外部文件不在小程序的 src 目录内，需明确交给 Taro 编译。
    compile: { include: [sharedCore, sharedData, sharedTargetReach, sharedTrajectory, sharedRiver, sharedKart] },
    webpackChain(chain) {
      // 只在输出阶段清理已移除的产物，保留工具使用的项目配置文件。
      chain.output.set('clean', { keep: /^project(?:\.private)?\.config\.json$/ })
      chain.output.set('chunkLoadingGlobal', webpackChunkGlobal)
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
