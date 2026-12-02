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
const aiGroups = ['openai', 'anthropic', 'gemini']
const legacyRoutingKeys = ['mode', 'proxyPort', 'socksEnabled', 'socksPort', 'groups', 'domains', 'unmatched']
const reserved = new Set([2375, 2376, 2379, 2380, 3089, 3099, 5050, 6443, 9222, 9229, 10250, 10255, 10808, 10819, 18789])
const port = value => Number.isInteger(value) && value >= 1024 && value <= 65535

export const defaultRouting = proxyPort => ({
  mode: 'bypass-cn', proxyPort, socksEnabled: false, socksPort: 10821,
  groups: [], domains: [], unmatched: 'reject',
  aiPolicyEnabled: false, aiNodeId: null, aiGroups: [...aiGroups],
})
export const defaultGuard = Object.freeze({ enabled: false, intervalSec: 180, failureThreshold: 3, target: 'cloudflare' })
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
  const { aiPolicyEnabled = false, aiNodeId = null, aiGroups: selected = aiGroups } = input
  if (typeof aiPolicyEnabled !== 'boolean' || (aiNodeId !== null && !isId(aiNodeId)) || !Array.isArray(selected) ||
      selected.length > aiGroups.length || selected.some(group => !aiGroups.includes(group))) {
    throw invalid('请选择有效的 AI 专用节点和服务范围。')
  }
  return { ...input, groups: [...new Set(input.groups)], domains: [...new Set(input.domains.map(value => value.toLowerCase()))],
    aiPolicyEnabled, aiNodeId, aiGroups: [...new Set(selected)] }
}

export function validateGuard(input) {
  if (!isObject(input) || Object.keys(input).some(key => !Object.hasOwn(defaultGuard, key))) {
    throw invalid('自动故障转移设置无效。')
  }
  const guard = { ...defaultGuard, ...input }
  if (typeof guard.enabled !== 'boolean' || ![60, 180, 300, 600].includes(guard.intervalSec) ||
      !Number.isInteger(guard.failureThreshold) || guard.failureThreshold < 2 || guard.failureThreshold > 5 ||
      !['cloudflare', 'github', 'openai'].includes(guard.target)) {
    throw invalid('自动故障转移设置无效。')
  }
  return guard
}

function resolveAiReference(routing, nodes) {
  if (routing.aiNodeId != null && !nodes.some(node => node.id === routing.aiNodeId)) return { ...routing, aiNodeId: null }
  return routing
}

function compatibleState(state) {
  const v2Routing = resolveAiReference(state.routing, state.nodes)
  const legacyRouting = Object.fromEntries(legacyRoutingKeys.map(key => [key, v2Routing[key]]))
  let legacy = legacyRouting
  if (legacyRouting.mode === 'direct') legacy = { ...legacyRouting, mode: 'domains', groups: [], domains: [], unmatched: 'direct' }
  if (legacyRouting.mode === 'bypass-cn') legacy = { ...legacyRouting, mode: 'domains', unmatched: 'reject' }
  // v1.1 reads routingPreset.routing for expanded modes, then regenerates the
  // preset on every save. The additive field survives older unrelated edits.
  const routingPreset = { legacy, v2Routing }
  if (expandedModes.has(legacyRouting.mode)) routingPreset.routing = legacyRouting
  return { ...state, routing: legacy, routingPreset, routingV2: { legacy: legacyRouting, routing: v2Routing } }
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
      return { schemaVersion: 1, nodes: [], subscriptions: [], activeNodeId: null, previousNodeId: null, proxyEnabled: true,
        routing: validateRouting(defaultRouting(proxyPort), managementPort), guard: { ...defaultGuard } }
    }
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid() || stat.size > maxStateBytes) {
        throw new Error('应用状态文件权限或大小无效。')
      }
      const { routingPreset, routingV2, ...state } = JSON.parse(readFileSync(fd, 'utf8'))
      if (state.schemaVersion !== 1 || !Array.isArray(state.nodes) || state.nodes.length > maxNodes ||
          !Array.isArray(state.subscriptions) || state.subscriptions.length > maxSubscriptions ||
          (Object.hasOwn(state, 'proxyEnabled') && typeof state.proxyEnabled !== 'boolean') ||
          state.nodes.some(node => !isId(node.id) || typeof node.name !== 'string' || !isObject(node.outbound)) ||
          state.subscriptions.some(sub => !isId(sub.id) || typeof sub.url !== 'string') ||
          [state.activeNodeId, state.previousNodeId].some(id => id !== null && !state.nodes.some(node => node.id === id))) {
        throw new Error('应用状态数据无效。')
      }
      const presetMatches = isDeepStrictEqual(state.routing, routingPreset?.legacy)
      const effectiveLegacy = presetMatches && expandedModes.has(routingPreset?.routing?.mode) ? routingPreset.routing : state.routing
      const selected = routingV2 && isDeepStrictEqual(effectiveLegacy, routingV2.legacy) ? routingV2.routing
        : !routingV2 && presetMatches ? routingPreset?.v2Routing ?? effectiveLegacy : effectiveLegacy
      const routing = resolveAiReference(validateRouting(selected, managementPort), state.nodes)
      return { ...state, proxyEnabled: state.proxyEnabled ?? true, routing, guard: validateGuard(state.guard ?? defaultGuard) }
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
