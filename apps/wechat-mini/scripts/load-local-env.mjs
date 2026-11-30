import { existsSync } from 'node:fs'
import { loadEnvFile } from 'node:process'
import { URL } from 'node:url'

// 构建和监听都读取这一份本机配置，重新生成 dist 后仍使用同一个 AppID。
const localEnv = new URL('../.env.local', import.meta.url)
if (existsSync(localEnv)) loadEnvFile(localEnv)
