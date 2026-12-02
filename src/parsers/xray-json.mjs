import { buildNode, parserError, requireImportText } from './node.mjs'

function transportFields(config = {}) {
  const tls = config.tlsSettings
  const reality = config.realitySettings
  const ws = config.wsSettings
  const grpc = config.grpcSettings
  const xhttp = config.xhttpSettings || config.splithttpSettings
  const usesXhttp = ['xhttp', 'splithttp'].includes(config.network)
  const host = usesXhttp ? xhttp?.host : ws?.host || ws?.headers?.Host || ws?.headers?.host
  const security = config.security
  if (tls?.allowInsecure || tls?.certificates?.length || tls?.pinnedPeerCertSha256 || reality?.mldsa65Verify) {
    throw parserError('此节点需要额外的 TLS 信任配置，无法导入。')
  }
  return {
    transport: config.network, security, host,
    path: usesXhttp ? xhttp?.path : ws?.path,
    mode: usesXhttp ? xhttp?.mode : undefined,
    fingerprint: security === 'reality' ? reality?.fingerprint : tls?.fingerprint,
    sni: security === 'reality' ? reality?.serverName : tls?.serverName,
    publicKey: reality?.password || reality?.publicKey,
    shortId: reality?.shortId, alpn: tls?.alpn,
    serviceName: grpc?.serviceName, multiMode: grpc?.multiMode,
    headerType: (config.rawSettings || config.tcpSettings)?.header?.type,
  }
}

function entries(outbound) {
  const { protocol, settings, streamSettings, tag } = outbound
  const transport = transportFields(streamSettings)
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw parserError('Xray 节点配置无效。')
  }
  if (protocol === 'vless' || protocol === 'vmess') {
    const servers = settings.address ? [settings] : Array.isArray(settings.vnext) ? settings.vnext : [settings]
    return servers.flatMap((server) => {
      const users = Array.isArray(server?.users) && server.users.length ? server.users : [server]
      return users.map((user) => ({
        ...transport, name: tag, protocol, address: server?.address, port: server?.port,
        uuid: user?.id, flow: user?.flow, encryption: user?.encryption, alterId: user?.alterId,
        cipher: user?.security,
      }))
    })
  }
  if (protocol !== 'shadowsocks' && protocol !== 'trojan') throw parserError('Xray 节点协议不受支持。')
  const servers = settings.address ? [settings] : Array.isArray(settings.servers) ? settings.servers : [settings]
  return servers.map((server) => ({
    ...transport, name: tag, protocol, address: server?.address, port: server?.port,
    method: server?.method, password: server?.password,
  }))
}

export function parseXrayJson(text) {
  let parsed
  try {
    parsed = JSON.parse(requireImportText(text))
  } catch {
    throw parserError('Xray JSON 格式无效。')
  }
  const outbounds = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.outbounds) ? parsed.outbounds : [parsed]
  const nodes = []
  let skipped = 0
  for (const outbound of outbounds) {
    try {
      for (const fields of entries(outbound)) {
        try {
          nodes.push(buildNode(fields))
        } catch {
          skipped++
        }
      }
    } catch {
      skipped++
    }
  }
  return { nodes, skipped }
}
