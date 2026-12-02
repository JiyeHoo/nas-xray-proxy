import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createStore } from './store.mjs'
import { createService } from './service.mjs'
import { createWebServer } from './server.mjs'
import { createXrayManager } from './xray/manager.mjs'
import { publicError } from './errors.mjs'

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv, options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '3092' },
    home: { type: 'string' },
    mount: { type: 'string', default: '' },
    'proxy-port': { type: 'string', default: '10820' },
    'trusted-host': { type: 'string', multiple: true },
    xray: { type: 'string' },
    help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('xray-proxy --home <私有目录> [--port 3092] [--proxy-port 10820] [--mount /openclaw/apps/xray-proxy]')
    return
  }
  if (values.host !== '127.0.0.1' || !values.home || !/^\d{4,5}$/.test(values.port) ||
      !/^\d{4,5}$/.test(values['proxy-port']) ||
      (values.mount && !/^\/openclaw\/apps\/[a-z][a-z0-9-]{0,62}$/.test(values.mount))) {
    throw new Error('请提供私有数据目录与有效的回环端口。')
  }
  const port = Number(values.port)
  if (port < 1024 || port > 65535 || [10808, 10819, 3099, 18789, 5050, 3089].includes(port)) {
    throw new Error('管理端口超出范围或已被系统保留。')
  }
  const trustedHosts = new Set((values['trusted-host'] ?? []).map(host => host.toLowerCase()))
  for (const host of trustedHosts) {
    if (!/^(?:[a-z0-9-]{1,63}\.)+[a-z0-9-]{1,63}$/.test(host)) throw new Error('可信管理域名无效。')
  }
  const home = resolve(values.home)
  const binary = values.xray ? resolve(values.xray) : fileURLToPath(new URL('../bin/nas-xray-core', import.meta.url))
  const store = createStore(home, { managementPort: port, proxyPort: Number(values['proxy-port']) })
  const manager = createXrayManager({ binary, home, managementPort: port })
  const service = createService({ store, manager, managementPort: port })
  const server = createWebServer({ service, mount: values.mount, trustedHosts })
  let stopping = false
  async function stop() {
    if (stopping) return
    stopping = true
    server.close()
    server.closeAllConnections()
    await Promise.all([service.close(), manager.close()])
  }
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop().catch(() => { process.exitCode = 1 }))
  try {
    if (store.initial.proxyEnabled) await manager.start(store.initial)
    if (stopping) return
    server.listen(port, values.host)
    await once(server, 'listening')
    service.startGuard()
    console.log('Xray 代理控制台已启动于 http://127.0.0.1:' + port)
  } catch (error) {
    await stop()
    if (error.code === 'EADDRINUSE') throw new Error('管理端口已被占用。')
    throw publicError(error)
  }
}
