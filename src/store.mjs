import { randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { invalid } from './errors.mjs'

export const maxNodes = 60
export const maxSubscriptions = 12
const maxStateBytes = 1024 * 1024
const expandedModes = new Set(['bypass-cn', 'direct'])
const groups = new Set(['openai', 'anthropic', 'gemini', 'github'])
const reserved = new Set([2375, 2376, 2379, 2380, 3089, 3099, 5050, 6443, 9222, 9229, 10250, 10255, 10808, 10819, 18789])
const port = value => Number.isInteger(value) && value >= 1024 && value <= 65535

export const defaultRouting = proxyPort => ({
  mode: 'bypass-cn', proxyPort, socksEnabled: false, socksPort: 10821,
  groups: [], domains: [], unmatched: 'reject',
})
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const isId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)

export function validateRouting(input, managementPort) {
  if (!isObject(input) || Object.keys(input).some(key => !Object.hasOwn(defaultRouting(), key)) ||
      !['domains', 'all', 'bypass-cn', 'direct'].includes(input.mode) || !['reject', 'direct'].includes(input.unmatched) ||
      typeof input.socksEnabled !== 'boolean') throw invalid('分流模式或未命中策略无效。')
  for (const value of [input.proxyPort, input.socksPort]) {
    if (!port(value) || reserved.has(value) || value === managementPort) {
      throw invalid('代理端口需在 1024–65535 之间，且不能使用系统保留端口。')
    }
  }
  if (input.proxyPort === input.socksPort) throw invalid('HTTP 与 SOCKS5 代理需要不同端口。')
  if (!Array.isArray(input.groups) || input.groups.length > groups.size || input.groups.some(value => !groups.has(value))) {
    throw invalid('请选择有效的域名预设。')
  }
  if (!Array.isArray(input.domains) || input.domains.length > 64 || input.domains.some(domain =>
    typeof domain !== 'string' || domain.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain))) {
    throw invalid('自定义规则只接受域名，如 example.com，每行一个。')
  }
  return { ...input, groups: [...new Set(input.groups)], domains: [...new Set(input.domains.map(value => value.toLowerCase()))] }
}

function compatibleState(state) {
  const { routing } = state
  if (!expandedModes.has(routing.mode)) return state

  // Older app versions can start after a platform rollback. Only restore the
  // newer preset when the older version has not since changed its routing.
  const legacy = routing.mode === 'direct'
    ? { ...routing, mode: 'domains', groups: [], domains: [], unmatched: 'direct' }
    : { ...routing, mode: 'domains', unmatched: 'reject' }
  return { ...state, routing: legacy, routingPreset: { routing, legacy } }
}

export function createStore(home, { managementPort, proxyPort = 10820 }) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const info = lstatSync(home)
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
    throw new Error('请指定当前用户所有的 0700 应用数据目录。')
  }
  const path = join(home, 'state.json')
  function load() {
    let fd
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return { schemaVersion: 1, nodes: [], subscriptions: [], activeNodeId: null, previousNodeId: null,
        routing: validateRouting(defaultRouting(proxyPort), managementPort) }
    }
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid() || stat.size > maxStateBytes) {
        throw new Error('应用状态文件权限或大小无效。')
      }
      const { routingPreset, ...state } = JSON.parse(readFileSync(fd, 'utf8'))
      if (state.schemaVersion !== 1 || !Array.isArray(state.nodes) || state.nodes.length > maxNodes ||
          !Array.isArray(state.subscriptions) || state.subscriptions.length > maxSubscriptions ||
          state.nodes.some(node => !isId(node.id) || typeof node.name !== 'string' || !isObject(node.outbound)) ||
          state.subscriptions.some(sub => !isId(sub.id) || typeof sub.url !== 'string') ||
          [state.activeNodeId, state.previousNodeId].some(id => id !== null && !state.nodes.some(node => node.id === id))) {
        throw new Error('应用状态数据无效。')
      }
      const selected = expandedModes.has(routingPreset?.routing?.mode) && isDeepStrictEqual(state.routing, routingPreset.legacy)
        ? routingPreset.routing : state.routing
      return { ...state, routing: validateRouting(selected, managementPort) }
    } catch {
      throw new Error('应用状态文件无法读取，请检查数据目录中的私有备份。')
    } finally { closeSync(fd) }
  }

  function save(state) {
    const bytes = Buffer.from(JSON.stringify(compatibleState(state)) + '\n')
    if (state.nodes.length > maxNodes || state.subscriptions.length > maxSubscriptions || bytes.length > maxStateBytes) {
      throw invalid('已达到节点、订阅数量或配置大小上限。')
    }
    const temp = join(home, '.state-' + randomUUID())
    try {
      const fd = openSync(temp, 'wx', 0o600)
      try {
        writeFileSync(fd, bytes)
        fsyncSync(fd)
      } finally { closeSync(fd) }
      renameSync(temp, path)
    } finally {
      try { unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }

  const initial = load()
  if (!lstatSync(path, { throwIfNoEntry: false })) save(initial)
  return { initial, save }
}
