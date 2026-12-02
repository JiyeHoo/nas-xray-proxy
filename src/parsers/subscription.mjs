import dns from 'node:dns/promises'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { hasClashProxies, parseClash } from './clash.mjs'
import { base64Text, MAX_IMPORT_BYTES, ParserError, parserError, requireImportText } from './node.mjs'
import { parseShareLink } from './uri.mjs'

const FETCH_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 4
const MAX_URL_LENGTH = 8192
const redirects = new Set([301, 302, 303, 307, 308])
const excludedAddresses = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) {
  excludedAddresses.addSubnet(address, prefix, 'ipv4')
}
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  excludedAddresses.addSubnet(address, prefix, 'ipv6')
}
const ipv6GlobalUnicast = new BlockList()
ipv6GlobalUnicast.addSubnet('2000::', 3, 'ipv6')

function allowedAddress(address) {
  const family = isIP(address)
  if (family === 4) return !excludedAddresses.check(address, 'ipv4')
  // This also excludes IPv4-mapped, NAT64, loopback, private and link-local IPv6.
  return family === 6 && ipv6GlobalUnicast.check(address, 'ipv6') && !excludedAddresses.check(address, 'ipv6')
}

function subscriptionError(message, code) {
  return parserError(message, code)
}

function privateDestination() {
  return subscriptionError('订阅地址必须指向公网。', 'SUBSCRIPTION_PRIVATE_ADDRESS')
}

export function validateSubscriptionUrl(input) {
  const urlText = typeof input === 'string' ? input.trim() : ''
  let url
  try {
    if (!/^https:\/\/[^/?#@\\\s]+(?:[/?#]|$)/iu.test(urlText) || urlText.length > MAX_URL_LENGTH ||
        /[\u0000-\u0020\u007f\\]/u.test(urlText)) {
      throw new Error()
    }
    url = new URL(urlText)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error()
  } catch {
    throw subscriptionError('请输入不带账号密码或片段的 HTTPS 订阅地址。', 'SUBSCRIPTION_INVALID_URL')
  }

  const hostname = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  if (isIP(hostname)) {
    if (!allowedAddress(hostname)) throw privateDestination()
  } else if (!hostname.includes('.') || /\.(?:localhost|local|internal|lan|localdomain|onion|home\.arpa)$/iu.test(hostname)) {
    throw privateDestination()
  }
  return url.href
}

function parsePlainLinks(text) {
  const nodes = []
  let skipped = 0
  for (const line of text.split(/\r?\n/u)) {
    const link = line.trim()
    if (!link || link.startsWith('#')) continue
    try {
      nodes.push(parseShareLink(link))
    } catch {
      skipped++
    }
  }
  return { nodes, skipped }
}

export function parseUriList(text) {
  const input = requireImportText(text)
  if (hasClashProxies(input)) {
    try {
      return parseClash(input)
    } catch {
      throw parserError('Clash 节点列表格式无效。')
    }
  }
  if (input && !input.includes('://')) {
    let decoded
    try {
      decoded = base64Text(input.replace(/\s/gu, ''))
    } catch {
      return parsePlainLinks(input)
    }
    if (decoded.includes('://')) return parsePlainLinks(decoded)
  }
  return parsePlainLinks(input)
}

export function parseSubscriptionUserinfo(headerValue) {
  if (typeof headerValue !== 'string' || headerValue.length > 1024) return null
  const info = {}
  const keys = ['upload', 'download', 'total', 'expire']
  for (const field of headerValue.split(';')) {
    if (!field.trim()) continue
    const match = /^([a-z][a-z0-9_-]*)\s*=\s*(\S+)$/i.exec(field.trim())
    if (!match) return null
    const key = match[1].toLowerCase()
    if (!keys.includes(key)) continue
    const value = match[2]
    if (Object.hasOwn(info, key) || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return null
    info[key] = Number(value)
  }
  if (keys.some(key => !Object.hasOwn(info, key))) return null
  return { ...info, expire: info.expire || null }
}

async function resolveAddress(hostname, resolve, signal) {
  const family = isIP(hostname)
  if (family) return { address: hostname, family }
  let stop
  const aborted = new Promise((_, reject) => {
    stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
  })
  try {
    signal.throwIfAborted()
    const addresses = await Promise.race([resolve(hostname, { all: true, verbatim: true }), aborted])
    if (!addresses.length) throw subscriptionError('订阅域名无法解析。', 'SUBSCRIPTION_LOOKUP_FAILED')
    if (addresses.some(({ address, family }) => family !== isIP(address) || !allowedAddress(address))) {
      throw privateDestination()
    }
    // Many NAS networks have IPv6 DNS records without a working IPv6 default route.
    return addresses.find((entry) => entry.family === 4) || addresses[0]
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

function requestPage(url, address, signal, request, agent) {
  return new Promise((resolve, reject) => {
    const pinnedLookup = (_hostname, options, callback) => {
      if (options?.all) callback(null, [address])
      else callback(null, address.address, address.family)
    }
    const req = request(url, {
      agent, family: address.family, autoSelectFamily: false, lookup: pinnedLookup, signal,
      headers: {
        Accept: 'text/plain, application/yaml, */*',
        'Accept-Encoding': 'identity',
        'User-Agent': 'nas-xray-proxy/1.0',
      },
    }, (res) => {
      res.on('error', reject)
      if (redirects.has(res.statusCode)) {
        const location = res.headers.location
        res.destroy()
        if (!location) {
          reject(subscriptionError('订阅重定向缺少目标。', 'SUBSCRIPTION_BAD_REDIRECT'))
          return
        }
        resolve({ location })
        return
      }
      if (res.statusCode !== 200 || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
        res.destroy()
        reject(subscriptionError('订阅服务器没有返回可读取的内容。', 'SUBSCRIPTION_HTTP_FAILED'))
        return
      }
      const tooLarge = () => {
        res.destroy()
        reject(subscriptionError('订阅内容超过 2 MiB。', 'SUBSCRIPTION_TOO_LARGE'))
      }
      if (Number(res.headers['content-length']) > MAX_IMPORT_BYTES) {
        tooLarge()
        return
      }
      let size = 0
      const chunks = []
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_IMPORT_BYTES) tooLarge()
        else chunks.push(chunk)
      })
      const userinfo = parseSubscriptionUserinfo(Object.entries(res.headers)
        .find(([name]) => name.toLowerCase() === 'subscription-userinfo')?.[1])
      res.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), userinfo }))
    })
    req.on('error', reject)
    req.end()
  })
}

export async function fetchSubscription(input, { resolve = dns.lookup, request = https.request } = {}) {
  let url = new URL(validateSubscriptionUrl(input))
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  // An explicit HTTPS agent bypasses ambient proxy configuration. Each request's lookup
  // returns just the validated DNS result and TLS still verifies the original host.
  const agent = new https.Agent({ keepAlive: false })
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const hostname = url.hostname.replace(/^\[|\]$/gu, '')
      const address = await resolveAddress(hostname, resolve, signal)
      signal.throwIfAborted()
      const result = await requestPage(url, address, signal, request, agent)
      if (result.text !== undefined) return { ...parseUriList(result.text), userinfo: result.userinfo }
      let next
      try {
        next = new URL(result.location, url)
      } catch {
        throw subscriptionError('订阅重定向目标无效。', 'SUBSCRIPTION_BAD_REDIRECT')
      }
      url = new URL(validateSubscriptionUrl(next.href))
    }
    throw subscriptionError('订阅重定向次数过多。', 'SUBSCRIPTION_BAD_REDIRECT')
  } catch (error) {
    if (signal.aborted) throw subscriptionError('拉取订阅超时。', 'SUBSCRIPTION_TIMEOUT')
    if (error instanceof ParserError) throw error
    throw subscriptionError('暂时无法读取订阅，请检查链接和网络。', 'SUBSCRIPTION_FETCH_FAILED')
  } finally {
    agent.destroy()
  }
}
