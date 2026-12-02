import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'

export const MAX_IMPORT_BYTES = 2 * 1024 * 1024
const protocols = new Set(['shadowsocks', 'vless', 'vmess', 'trojan'])
const methods = new Set([
  'aes-256-gcm', 'aes-128-gcm', 'chacha20-ietf-poly1305', 'chacha20-poly1305',
  'xchacha20-ietf-poly1305', 'xchacha20-poly1305',
  '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305',
])
const ciphers = new Set(['auto', 'aes-128-gcm', 'chacha20-poly1305', 'none', 'zero'])
const transportNames = new Map([
  ['tcp', 'tcp'], ['raw', 'tcp'], ['ws', 'ws'], ['websocket', 'ws'],
  ['grpc', 'grpc'], ['xhttp', 'xhttp'], ['splithttp', 'xhttp'],
])
const fingerprints = new Set([
  'chrome', 'firefox', 'safari', 'ios', 'android', 'edge', '360', 'qq', 'random',
  'randomized', 'golang', 'unsafe',
])
const control = /[\u0000-\u001f\u007f]/u

export class ParserError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
    this.status = 400
    this.statusCode = 400
  }
}

export function parserError(message, code = 'INVALID_IMPORT') {
  return new ParserError(message, code)
}

export function requireImportText(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) {
    throw parserError('导入内容超过 2 MiB 或格式不正确。')
  }
  return text.replace(/^\uFEFF/u, '').trim()
}

export function base64Text(text) {
  if (typeof text !== 'string' || !/^[a-z0-9+/_-]+={0,2}$/iu.test(text) ||
      text.replace(/=+$/u, '').length % 4 === 1) {
    throw parserError('Base64 内容无效。')
  }
  const bytes = Buffer.from(text, 'base64')
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

function string(value, label, max, { optional = false, trim = false, pattern } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return ''
  if (typeof value !== 'string') throw parserError(label + '无效。')
  const result = trim ? value.trim() : value
  if (!result || result.length > max || control.test(result) || (pattern && !pattern.test(result))) {
    throw parserError(label + '无效。')
  }
  return result
}

function integer(value, label, minimum, maximum) {
  const number = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw parserError(label + '无效。')
  }
  return number
}

function host(value, label, optional = false) {
  const input = string(value, label, 255, { optional, trim: true }).toLowerCase()
  if (!input || isIP(input)) return input
  if (input.startsWith('[') && input.endsWith(']') && isIP(input.slice(1, -1)) === 6) {
    return input.slice(1, -1)
  }
  // domainToASCII uses URL parsing rules, so reject URL delimiters before converting.
  if (/[\s\/@?#:\\%[\]]/u.test(input)) throw parserError(label + '无效。')
  const ascii = domainToASCII(input).replace(/\.$/u, '')
  if (!ascii || ascii.length > 253 || ascii.split('.').some((part) =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))) {
    throw parserError(label + '无效。')
  }
  return ascii
}

function httpHost(value) {
  const input = string(value, 'HTTP 主机名', 261, { optional: true, trim: true })
  const withPort = /^(\[[a-f0-9:.]+\]|[^:]+):(\d+)$/iu.exec(input)
  if (!withPort) return host(input, 'HTTP 主机名', true)
  const address = host(withPort[1], 'HTTP 主机名')
  const port = integer(withPort[2], 'HTTP 端口', 1, 65535)
  return (isIP(address) === 6 ? `[${address}]` : address) + ':' + port
}

function streamSettings(fields, protocol) {
  const network = transportNames.get(fields.transport || 'tcp')
  const security = fields.security || (protocol === 'trojan' ? 'tls' : 'none')
  if (!network || !['tls', 'reality', 'none'].includes(security)) {
    throw parserError('传输方式或加密类型不受支持。')
  }
  if (security === 'reality' && network === 'ws') throw parserError('REALITY 不支持 WebSocket。')
  if (fields.headerType && fields.headerType !== 'none') throw parserError('此传输头类型不受支持。')
  if (protocol === 'trojan' && security === 'none') throw parserError('Trojan 需要传输加密。')
  if (network === 'tcp' && security === 'none') return undefined
  const stream = { network, security }
  if (security !== 'none') {
    const serverName = host(fields.sni, 'SNI', security !== 'reality')
    const fp = string(fields.fingerprint, 'TLS 指纹', 32, { optional: true }).toLowerCase()
    if (fp && !fingerprints.has(fp)) throw parserError('TLS 指纹不受支持。')
    if (security === 'tls') {
      let alpn
      if (fields.alpn !== undefined) {
        if (!Array.isArray(fields.alpn) || fields.alpn.length > 8) throw parserError('ALPN 无效。')
        alpn = fields.alpn.map((item) => string(item, 'ALPN', 40, { pattern: /^[a-z0-9./_-]+$/iu }))
      }
      stream.tlsSettings = {
        ...(serverName && { serverName }),
        ...(fp && { fingerprint: fp }),
        ...(alpn?.length && { alpn }),
      }
    } else {
      const publicKey = string(fields.publicKey, 'REALITY 公钥', 43, { pattern: /^[a-z0-9_-]{43}$/iu })
      const shortId = string(fields.shortId, 'REALITY Short ID', 16, {
        optional: true, pattern: /^(?:[a-f0-9]{2}){1,8}$/iu,
      }).toLowerCase()
      stream.realitySettings = { serverName, fingerprint: fp || 'chrome', publicKey, shortId }
    }
  }
  if (network === 'ws' || network === 'xhttp') {
    const path = string(fields.path || '/', 'HTTP 路径', 1024, { pattern: /^\/(?!\/)[^\s#\\]*$/u })
    const hostname = httpHost(fields.host)
    if (network === 'ws') {
      stream.wsSettings = { path, ...(hostname && { host: hostname }) }
    } else {
      const mode = fields.mode || 'auto'
      if (!['auto', 'packet-up', 'stream-up', 'stream-one'].includes(mode)) {
        throw parserError('XHTTP 模式不受支持。')
      }
      stream.xhttpSettings = { path, mode, ...(hostname && { host: hostname }) }
    }
  }
  if (network === 'grpc') {
    const serviceName = string(fields.serviceName, 'gRPC 服务名', 200, {
      pattern: /^[a-z0-9_.~/%-]+$/iu,
    })
    stream.grpcSettings = {
      serviceName,
      ...(fields.multiMode === true && { multiMode: true }),
    }
  }
  return stream
}

export function buildNode(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw parserError('节点格式无效。')
  const protocol = fields.protocol === 'ss' ? 'shadowsocks' : fields.protocol
  if (!protocols.has(protocol)) throw parserError('节点协议不受支持。')
  const address = host(fields.address, '服务器地址')
  const port = integer(fields.port, '服务器端口', 1, 65535)
  const name = string(fields.name, '节点名称', 120, { optional: true, trim: true }) ||
    `${protocol} ${address}:${port}`
  let settings
  if (protocol === 'shadowsocks' || protocol === 'trojan') {
    const password = string(fields.password, '节点密码', 1024)
    const server = { address, port, password }
    if (protocol === 'shadowsocks') {
      const method = typeof fields.method === 'string' ? fields.method.toLowerCase() : ''
      if (!methods.has(method)) throw parserError('Shadowsocks 加密方式不受支持。')
      server.method = method
    }
    settings = { servers: [server] }
  } else {
    const id = string(fields.uuid, 'UUID', 36, {
      pattern: /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu,
    }).toLowerCase()
    let user
    if (protocol === 'vless') {
      if (fields.encryption && fields.encryption !== 'none') throw parserError('VLESS 节点加密类型不受支持。')
      const flow = fields.flow || ''
      if (!['', 'xtls-rprx-vision', 'xtls-rprx-vision-udp443'].includes(flow)) {
        throw parserError('VLESS 流控不受支持。')
      }
      user = { id, encryption: 'none', ...(flow && { flow }) }
    } else {
      const alterId = integer(fields.alterId ?? 0, 'VMess Alter ID', 0, 65535)
      const security = fields.cipher || 'auto'
      if (!ciphers.has(security)) throw parserError('VMess 加密方式不受支持。')
      user = { id, alterId, security }
    }
    settings = { vnext: [{ address, port, users: [user] }] }
  }
  const stream = streamSettings(fields, protocol)
  return { name, outbound: { protocol, settings, ...(stream && { streamSettings: stream }) } }
}

export function outboundToFields(outbound) {
  const { protocol, settings, streamSettings: stream = {} } = outbound
  const server = settings.servers?.[0] || settings.vnext[0]
  const user = server.users?.[0]
  const tls = stream.tlsSettings || stream.realitySettings || {}
  const http = stream.wsSettings || stream.xhttpSettings || {}
  return {
    protocol, address: server.address, port: server.port,
    password: server.password, method: server.method, uuid: user?.id, flow: user?.flow,
    alterId: user?.alterId, cipher: protocol === 'vmess' ? user?.security : undefined,
    security: stream.security || 'none', transport: stream.network || 'tcp',
    sni: tls.serverName, fingerprint: tls.fingerprint, alpn: tls.alpn,
    publicKey: tls.publicKey, shortId: tls.shortId, path: http.path, host: http.host, mode: http.mode,
    serviceName: stream.grpcSettings?.serviceName, multiMode: stream.grpcSettings?.multiMode,
  }
}

export function parseManual(fields) {
  return { nodes: [buildNode(fields)], skipped: 0 }
}
