import { base64Text, buildNode, parserError } from './node.mjs'

const MAX_URI_LENGTH = 8192

function userInfo(url) {
  return decodeURIComponent(url.username + (url.password ? ':' + url.password : ''))
}

function urlParts(url) {
  if (!/^:\d+$/u.test(url.host.slice(url.hostname.length)) || (url.pathname && url.pathname !== '/')) {
    throw parserError('分享链接的服务器地址无效。')
  }
  return { name: decodeURIComponent(url.hash.slice(1)), address: url.hostname, port: url.port }
}

function shadowsocks(link) {
  const suffix = link.indexOf('#')
  const name = suffix === -1 ? '' : decodeURIComponent(link.slice(suffix + 1))
  let authority = link.slice(5, suffix === -1 ? undefined : suffix)
  if (!authority.includes('@')) authority = base64Text(decodeURIComponent(authority))
  const at = authority.lastIndexOf('@')
  if (at < 1) throw parserError('Shadowsocks 分享链接无效。')
  const url = new URL('ss://' + authority.slice(at + 1))
  if ([...url.searchParams.keys()].some((key) => key !== '')) {
    throw parserError('此 Shadowsocks 分享链接需要额外插件，无法导入。')
  }

  const user = decodeURIComponent(authority.slice(0, at))
  const credentials = user.includes(':') ? user : base64Text(user)
  const colon = credentials.indexOf(':')
  if (colon < 1) throw parserError('Shadowsocks 分享链接无效。')
  return buildNode({
    ...urlParts(url), name, protocol: 'shadowsocks',
    method: credentials.slice(0, colon), password: credentials.slice(colon + 1),
  })
}

function vmess(link) {
  const encoded = link.slice('vmess://'.length).split('#', 1)[0]
  const node = JSON.parse(base64Text(decodeURIComponent(encoded)))
  if (!node || typeof node !== 'object' || Array.isArray(node)) throw parserError('VMess 分享链接无效。')
  return buildNode({
    name: node.ps, protocol: 'vmess', address: node.add, port: node.port,
    uuid: node.id, alterId: node.aid || 0, cipher: node.scy,
    security: node.tls || 'none', transport: node.net, headerType: node.type,
    sni: node.sni, fingerprint: node.fp, path: node.path, host: node.host,
    serviceName: node.serviceName || node.path,
    alpn: typeof node.alpn === 'string' && node.alpn ? node.alpn.split(',') : undefined,
  })
}

export function parseShareLink(link) {
  if (link.length > MAX_URI_LENGTH) throw parserError('分享链接长度无效。')
  const scheme = link.slice(0, link.indexOf(':')).toLowerCase()
  if (scheme === 'ss') return shadowsocks(link)
  if (scheme === 'vmess') return vmess(link)
  if (scheme !== 'vless' && scheme !== 'trojan') throw parserError('分享链接协议不受支持。')

  const url = new URL(link)
  const query = url.searchParams
  return buildNode({
    ...urlParts(url), protocol: scheme,
    ...(scheme === 'vless' ? { uuid: userInfo(url) } : { password: userInfo(url) }),
    flow: query.get('flow'), encryption: query.get('encryption'),
    security: query.get('security'), transport: query.get('type'), sni: query.get('sni'),
    fingerprint: query.get('fp'), publicKey: query.get('pbk'), shortId: query.get('sid'),
    path: query.get('path'), host: query.get('host'), serviceName: query.get('serviceName'),
    headerType: query.get('headerType'), mode: query.get('mode'),
    alpn: query.get('alpn')?.split(','),
  })
}
