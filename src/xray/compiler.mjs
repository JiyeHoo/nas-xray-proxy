import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { invalid } from '../errors.mjs'
import { fallbackGeo } from './geo.mjs'
import { probeTargets } from './probe-targets.mjs'

export const loopback = '127.0.0.1'
export const probeHost = probeTargets.openai.host
export const routingGroups = Object.freeze({
  openai: Object.freeze(['api.openai.com', 'chatgpt.com', 'oaistatic.com', 'oaiusercontent.com']),
  anthropic: Object.freeze(['anthropic.com', 'claude.ai', 'claude.com']),
  gemini: Object.freeze(['gemini.google.com', 'generativelanguage.googleapis.com', 'aistudio.google.com', 'ai.google.dev']),
  github: Object.freeze(['github.com', 'githubusercontent.com', 'githubassets.com']),
})

const reservedPorts = new Set([2375, 2376, 2379, 2380, 3089, 3099, 5050, 6443, 9222, 9229, 10250, 10255, 10808, 10819, 18789])
const inboundTags = { http: 'proxy-http', socks: 'proxy-socks', probe: 'probe-http' }
const outboundTags = { reject: 'reject', direct: 'direct' }
const aiGroups = ['openai', 'anthropic', 'gemini']
const dedicatedGroups = {
  ...routingGroups,
  openai: ['openai.com', ...routingGroups.openai.filter(domain => domain !== probeHost)],
}
const staticGroupName = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', github: 'GitHub' }
const descriptions = {
  global: '全局代理默认规则', direct: '全部直连规则', privacy: '局域网或保留地址 (geoip:private)',
  mainlandDomain: '绕过中国大陆 (geosite:cn)', mainlandIp: '绕过中国大陆 (geoip:cn)',
  mainlandFallback: '未命中大陆或内网规则', custom: '自定义域名规则', unmatched: '未命中域名分流规则',
}
const probeDomains = Object.values(probeTargets).map(({ host }) => 'full:' + host)
const protocols = new Set(['shadowsocks', 'vless', 'vmess', 'trojan'])
const domainPattern = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])?$/i

export function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535
}

export function availableInternalPort(port, excluded) {
  return validPort(port) && !reservedPorts.has(port) && !excluded.includes(port)
}

export function assertProxyPorts(routing, managementPort) {
  const { proxyPort, socksPort } = routing
  const ports = [proxyPort, socksPort]
  if (ports.some(port => !validPort(port) || reservedPorts.has(port) || port === managementPort) ||
      proxyPort === socksPort) {
    throw new Error('代理端口无效、重复或属于系统保留端口')
  }
}

export function nodeTag(id) {
  if (typeof id !== 'string' || !/^[a-z\d_-]{1,100}$/i.test(id)) throw new Error('节点标识无效')
  return 'node_' + id
}

function businessDomains({ groups, domains }, presets = routingGroups) {
  const fromGroups = groups.flatMap(group => {
    if (!Object.hasOwn(presets, group)) throw new Error('分流域名组无效')
    return presets[group]
  })
  return [...new Set([...fromGroups, ...domains].map(domain => {
    if (typeof domain !== 'string' || !/^[^:/?#@\s]+$/u.test(domain)) throw new Error('分流域名无效')
    const ascii = domainToASCII(domain.trim().replace(/\.$/, '')).toLowerCase()
    if (ascii.length > 253 || !domainPattern.test(ascii)) throw new Error('分流域名无效')
    return 'domain:' + ascii
  }))]
}

function domainMatches(hostname, domain) {
  return hostname === domain || hostname.endsWith('.' + domain)
}

export function routesThroughNode(routing, hostname) {
  if (routing.mode === 'all') return true
  return routing.mode === 'domains' && businessDomains(routing).some(rule => domainMatches(hostname, rule.slice(7)))
}

function businessRules(state) {
  const { routing, activeNodeId, nodes } = state
  const activeTag = activeNodeId == null ? outboundTags.reject : nodeTag(activeNodeId)
  const aiEnabled = routing.aiPolicyEnabled === true && nodes.some(node => node.id === routing.aiNodeId)
  const groups = Array.isArray(routing.aiGroups) ? routing.aiGroups.filter(group => aiGroups.includes(group)) : aiGroups
  const aiDomains = aiEnabled ? businessDomains({ groups, domains: [] }, dedicatedGroups) : []
  const ai = aiDomains.length && routing.aiNodeId !== activeNodeId ? [{
    kind: 'ai', domain: aiDomains, outboundTag: nodeTag(routing.aiNodeId),
  }] : []
  switch (routing.mode) {
    case 'all': return [{ kind: 'global', outboundTag: activeTag }]
    case 'direct': return [{ kind: 'direct', outboundTag: outboundTags.direct }]
    case 'bypass-cn': {
      const privateRule = { kind: 'privacy', ip: ['geoip:private'], outboundTag: outboundTags.direct }
      const mainlandDomain = { kind: 'mainlandDomain', domain: ['geosite:cn'], outboundTag: outboundTags.direct }
      const mainlandIp = { kind: 'mainlandIp', ip: ['geoip:cn'], outboundTag: outboundTags.direct }
      const fallback = { kind: 'mainlandFallback', outboundTag: activeTag }
      return ai.length ? [privateRule, ...ai, mainlandDomain, mainlandIp, fallback]
        : [mainlandDomain, { ...mainlandIp, ip: [...privateRule.ip, ...mainlandIp.ip] }, fallback]
    }
    case 'domains': {
      const mainAiDomains = routing.aiNodeId === activeNodeId ? aiDomains : []
      const domain = [...new Set([...mainAiDomains, ...businessDomains(routing)])]
      const main = domain.length ? [{ kind: 'custom', domain, mainAiDomains, outboundTag: activeTag }] : []
      return [...ai, ...main, { kind: 'unmatched', outboundTag: outboundTags[routing.unmatched] }]
    }
    default: throw new Error('分流模式无效')
  }
}

function targetHost(rawInput) {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (!raw || raw.length > 2048 || /[\\\u0000-\u0020\u007f]/.test(raw)) throw invalid('请输入有效的域名、IP 或 HTTP(S) 地址。')
  const bare = raw.replace(/^\[([^\]]+)\]$/, '$1')
  if (isIP(bare)) return bare.toLowerCase()
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw)
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol) || raw.startsWith('/')) throw new Error()
    const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '')
    if (isIP(host) || host === 'localhost' || (host.length <= 253 && domainPattern.test(host))) return host
  } catch { /* Map URL parser errors to the same public validation error. */ }
  throw invalid('请输入有效的域名、IP 或 HTTP(S) 地址。')
}

export function evaluateDomainRule(state, rawInput, { geo = fallbackGeo, addresses } = {}) {
  const host = targetHost(rawInput)
  const ips = isIP(host) ? [host] : host === 'localhost' ? [loopback, '::1'] : addresses
  let uncertainty = geo === fallbackGeo && state.routing.mode === 'bypass-cn' ? '未读取完整 Geo 规则，结果为预估。' : null
  for (const rule of businessRules(state)) {
    let matched = descriptions[rule.kind]
    if (rule.ip) {
      if (!ips) {
        uncertainty ??= '未获得 DNS 解析结果，Xray 连线时还会检查目标 IP。'
      }
      const key = rule.ip.find(tag => ips?.some(ip => tag === 'geoip:private' ? geo.isPrivate(ip) : geo.isChinaIp(ip)))
      if (!key) continue
      if (key === 'geoip:private') matched = descriptions.privacy
    }
    if (rule.domain?.[0] === 'geosite:cn') {
      if (!geo.isChinaDomain(host)) {
        if (geo.hasRegexGaps) uncertainty ??= '检测器无法解释个别 GeoSite 表达式，实际连线以 Xray 路由为准。'
        continue
      }
    } else if (rule.domain) {
      const domain = rule.domain.find(value => domainMatches(host, value.slice(7)))?.slice(7)
      if (!domain) continue
      const aiViaMain = rule.mainAiDomains?.includes('domain:' + domain)
      const isAiRule = rule.kind === 'ai' || aiViaMain
      const groups = isAiRule ? state.routing.aiGroups ?? aiGroups : state.routing.groups
      const presets = isAiRule ? dedicatedGroups : routingGroups
      const group = groups.find(name => presets[name]?.includes(domain))
      matched = group
        ? (rule.kind === 'ai' ? 'AI 专用分流 · ' : aiViaMain ? 'AI 服务走主节点 · ' : '') +
          staticGroupName[group] + ' 预设组 (domain:' + domain + ')'
        : descriptions.custom + ' (domain:' + domain + ')'
    }
    const { outboundTag } = rule
    const node = outboundTag.startsWith('node_') ? state.nodes.find(item => nodeTag(item.id) === outboundTag) : null
    const action = node ? (rule.kind === 'ai' ? 'ai-proxy' : 'proxy') : outboundTag === outboundTags.direct ? 'direct' : 'reject'
    if (action === 'reject' && rule.kind !== 'unmatched') matched += ' · 未选择主节点'
    return { host, action, outboundTag, nodeId: node?.id ?? null, nodeName: node?.name ?? null, matchedRule: matched, note: uncertainty }
  }
}

function compileNodeOutbounds(nodes) {
  const tags = new Set()
  const outbounds = nodes.map(({ id, outbound }) => {
    const tag = nodeTag(id)
    if (tags.has(tag) || !protocols.has(outbound?.protocol)) throw new Error('节点配置无效或重复')
    tags.add(tag)
    return { ...outbound, tag }
  })
  return { tags, outbounds }
}

function compileProbe(tags, { probePort, probeSecret, excludePorts }) {
  if (!availableInternalPort(probePort, excludePorts) ||
      typeof probeSecret !== 'string' || !/^[a-z\d_-]{1,256}$/i.test(probeSecret)) {
    throw new Error('测速监听参数无效')
  }
  const inboundTag = [inboundTags.probe]
  return {
    inbound: { tag: inboundTags.probe, listen: loopback, port: probePort, protocol: 'http',
      settings: { accounts: [...tags].map(user => ({ user, pass: probeSecret })) } },
    rules: [
      ...[...tags].map(tag => ({
        type: 'field', inboundTag, user: [tag], domain: [...probeDomains], network: 'tcp', port: '443', outboundTag: tag,
      })),
      { type: 'field', inboundTag, outboundTag: outboundTags.reject },
    ],
  }
}

export function compileProbeXray(nodes, { probePort, probeSecret, excludePorts = [] }) {
  const { tags, outbounds } = compileNodeOutbounds(nodes)
  if (!tags.size) throw new Error('请选择需要测速的节点')
  const { inbound, rules } = compileProbe(tags, { probePort, probeSecret, excludePorts })
  return {
    log: { loglevel: 'none' },
    inbounds: [inbound],
    outbounds: [{ tag: outboundTags.reject, protocol: 'blackhole' }, ...outbounds],
    routing: { domainStrategy: 'AsIs', rules },
  }
}

export function compileXray(state, { probePort, probeSecret, statsPort, managementPort } = {}) {
  const { routing, nodes, activeNodeId } = state
  assertProxyPorts(routing, managementPort)
  if (!['reject', 'direct'].includes(routing.unmatched)) throw new Error('分流模式无效')

  const inbounds = [{ tag: inboundTags.http, listen: loopback, port: routing.proxyPort, protocol: 'http' }]
  if (routing.socksEnabled) {
    inbounds.push({
      tag: inboundTags.socks, listen: loopback, port: routing.socksPort, protocol: 'socks',
      settings: { auth: 'noauth', udp: false },
    })
  }
  const businessInbounds = inbounds.map(({ tag }) => tag)

  const { tags, outbounds: nodeOutbounds } = compileNodeOutbounds(nodes)
  const activeTag = activeNodeId == null ? outboundTags.reject : nodeTag(activeNodeId)
  if (activeNodeId != null && !tags.has(activeTag)) throw new Error('当前节点不存在')

  const rules = []
  let telemetry = {}
  if (statsPort !== undefined) {
    if (!availableInternalPort(statsPort, [routing.proxyPort, routing.socksPort, managementPort, probePort])) {
      throw new Error('流量统计监听参数无效')
    }
    inbounds.push({ tag: 'api-in', listen: loopback, port: statsPort, protocol: 'dokodemo-door', settings: { address: loopback } })
    rules.push({ type: 'field', inboundTag: ['api-in'], outboundTag: 'api' })
    telemetry = {
      stats: {}, api: { tag: 'api', services: ['StatsService'] },
      policy: { system: { statsInboundUplink: true, statsInboundDownlink: true,
        statsOutboundUplink: true, statsOutboundDownlink: true } },
    }
  }
  if (tags.size) {
    const probe = compileProbe(tags, { probePort, probeSecret, excludePorts: [routing.proxyPort, routing.socksPort, managementPort, statsPort] })
    inbounds.push(probe.inbound)
    rules.push(...probe.rules)
  }

  return {
    log: { loglevel: 'none' },
    ...telemetry,
    inbounds,
    outbounds: [
      { tag: outboundTags.reject, protocol: 'blackhole' },
      { tag: outboundTags.direct, protocol: 'freedom' },
      ...nodeOutbounds,
    ],
    routing: {
      domainStrategy: routing.mode === 'bypass-cn' ? 'IPOnDemand' : 'AsIs',
      rules: [...rules, ...businessRules(state).map(({ kind, mainAiDomains, ...rule }) => ({ type: 'field', inboundTag: businessInbounds, ...rule }))],
    },
  }
}
