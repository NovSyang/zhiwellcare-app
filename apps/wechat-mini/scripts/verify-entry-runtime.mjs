import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, extname, resolve, sep } from 'node:path'
import { setTimeout, clearTimeout } from 'node:timers'
import { createContext, runInContext } from 'node:vm'

/** 加载生成的应用和页面代码，捕获仅检查文件是否存在会漏掉的模块错误。 */
export async function verifyEntryRuntime(output, routes) {
  const legacyChunks = [[[76, 96, 907], {}]]
  const windowInfo = { windowWidth: 375, windowHeight: 667, SDKVersion: '3.18.1', platform: 'devtools' }
  const wx = {
    // 模拟开发者工具里仍有上一版的公共块，当前包不能使用这份模块表。
    webpackJsonp: legacyChunks,
    getSystemInfoSync: () => windowInfo,
    getAppBaseInfo: () => windowInfo,
    getWindowInfo: () => windowInfo,
    getDeviceInfo: () => windowInfo,
    canIUse: () => true,
    getSystemSetting: () => ({ bluetoothEnabled: false }),
    getStorage: ({ fail }) => fail({ errMsg: 'getStorage:fail data not found' }),
    nextTick: (callback) => setTimeout(callback, 0),
  }
  const pages = new Map()
  let app
  let current = 'pages/device/index'
  const context = createContext({
    wx, setTimeout, clearTimeout,
    App: (options) => { app = options },
    Page: (options) => { pages.set(current, options) },
    Component: () => {},
    getApp: () => app,
    getCurrentPages: () => [{ route: current }],
  })
  const root = resolve(output)
  const cache = new Map()
  function load(file) {
    assert.ok(file.startsWith(root + sep), `发现项目外脚本 ${file}`)
    if (cache.has(file)) return cache.get(file).exports
    const module = { exports: {} }
    cache.set(file, module)
    const body = readFileSync(file, 'utf8')
    const evaluate = runInContext(`(function(require, module, exports) {${body}\n})`, context, { filename: file })
    evaluate((request) => {
      assert.ok(request.startsWith('.'), `不支持的微信脚本依赖 ${request}`)
      const script = resolve(dirname(file), extname(request) ? request : `${request}.js`)
      return load(script)
    }, module, module.exports)
    return module.exports
  }
  load(resolve(root, 'app.js'))
  assert.ok(app, '应用入口未注册')
  for (const route of routes) {
    current = route
    load(resolve(root, `${route}.js`))
    assert.equal(typeof pages.get(route)?.onLoad, 'function', `${route} 未正常注册 Page`)
  }
  assert.equal(legacyChunks.push, Array.prototype.push, '当前构建不应使用旧模块队列')

  // 模拟设备页首次打开，无蓝牙连接时仍需把页头和扫描入口送到视图层。
  current = 'pages/device/index'
  const page = pages.get(current)
  page.route = current
  page.__route__ = current
  try {
    const rendered = new Promise((resolveView, reject) => {
      const timeout = setTimeout(() => reject(new Error('设备页未提交首屏数据')), 1500)
      page.setData = (data, callback) => {
        const view = JSON.stringify(data)
        if (view.includes('扫描蓝牙设备')) {
          clearTimeout(timeout)
          resolveView(view)
        }
        callback?.()
      }
      app.onLaunch?.({ path: current, query: {} })
      page.onLoad({})
      page.onShow()
      page.onReady()
    })
    assert.match(await rendered, /腕部训练设备/)
  } finally {
    page.onHide?.()
  }
}
