import { domainToASCII } from 'node:url'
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
const probeDomains = Object.values(probeTargets).map(({ host }) => 'full:' + host)
const protocols = new Set(['shadowsocks', 'vless', 'vmess', 'trojan'])
const domainPattern = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])?$/i

export function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535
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

function businessDomains({ groups, domains }) {
  const fromGroups = groups.flatMap(group => {
    if (!Object.hasOwn(routingGroups, group)) throw new Error('分流域名组无效')
    return routingGroups[group]
  })
  const normalized = [...fromGroups, ...domains].map(domain => {
    if (typeof domain !== 'string' || !/^[^:/?#@\s]+$/u.test(domain)) throw new Error('分流域名无效')
    const ascii = domainToASCII(domain.trim().replace(/\.$/, '')).toLowerCase()
    if (ascii.length > 253 || !domainPattern.test(ascii)) throw new Error('分流域名无效')
    return 'domain:' + ascii
  })
  return [...new Set(normalized)]
}

export function routesThroughNode(routing, hostname) {
  if (routing.mode === 'all') return true
  return routing.mode === 'domains' && businessDomains(routing).some(rule => {
    const domain = rule.slice('domain:'.length)
    return hostname === domain || hostname.endsWith('.' + domain)
  })
}

function businessRules(routing, inboundTag, activeTag) {
  const inbound = { type: 'field', inboundTag }
  switch (routing.mode) {
    case 'all': return [{ ...inbound, outboundTag: activeTag }]
    case 'direct': return [{ ...inbound, outboundTag: outboundTags.direct }]
    case 'bypass-cn': return [
      { ...inbound, domain: ['geosite:cn'], outboundTag: outboundTags.direct },
      { ...inbound, ip: ['geoip:private', 'geoip:cn'], outboundTag: outboundTags.direct },
      { ...inbound, outboundTag: activeTag },
    ]
    case 'domains': {
      const domain = businessDomains(routing)
      const fallback = { ...inbound, outboundTag: outboundTags[routing.unmatched] }
      return domain.length ? [{ ...inbound, domain, outboundTag: activeTag }, fallback] : [fallback]
    }
    default: throw new Error('分流模式无效')
  }
}

export function compileXray(state, { probePort, probeSecret, managementPort } = {}) {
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

  const tags = new Set()
  const nodeOutbounds = nodes.map(({ id, outbound }) => {
    const tag = nodeTag(id)
    if (tags.has(tag) || !protocols.has(outbound?.protocol)) throw new Error('节点配置无效或重复')
    tags.add(tag)
    return { ...outbound, tag }
  })
  const activeTag = activeNodeId == null ? outboundTags.reject : nodeTag(activeNodeId)
  if (activeNodeId != null && !tags.has(activeTag)) throw new Error('当前节点不存在')

  const rules = []
  if (tags.size) {
    if (!validPort(probePort) || [routing.proxyPort, routing.socksPort, managementPort].includes(probePort) ||
        typeof probeSecret !== 'string' || !/^[a-z\d_-]{1,256}$/i.test(probeSecret)) {
      throw new Error('测速监听参数无效')
    }
    inbounds.push({
      tag: inboundTags.probe, listen: loopback, port: probePort, protocol: 'http',
      settings: { accounts: [...tags].map(user => ({ user, pass: probeSecret })) },
    })
    for (const tag of tags) {
      rules.push({
        type: 'field', inboundTag: [inboundTags.probe], user: [tag], domain: [...probeDomains],
        network: 'tcp', port: '443', outboundTag: tag,
      })
    }
    rules.push({ type: 'field', inboundTag: [inboundTags.probe], outboundTag: outboundTags.reject })
  }

  return {
    log: { loglevel: 'none' },
    inbounds,
    outbounds: [
      { tag: outboundTags.reject, protocol: 'blackhole' },
      { tag: outboundTags.direct, protocol: 'freedom' },
      ...nodeOutbounds,
    ],
    routing: {
      domainStrategy: routing.mode === 'bypass-cn' ? 'IPOnDemand' : 'AsIs',
      rules: [...rules, ...businessRules(routing, businessInbounds, activeTag)],
    },
  }
}
