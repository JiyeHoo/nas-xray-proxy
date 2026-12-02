import { buildNode, parserError } from './node.mjs'

const MAX_YAML_DEPTH = 12

function uncomment(line) {
  let quote = ''
  for (let index = 0; index < line.length; index++) {
    const char = line[index]
    if (quote === '"' && char === '\\') {
      index++
    } else if (quote === char) {
      quote = ''
    } else if (!quote && (char === '"' || char === "'")) {
      quote = char
    } else if (!quote && char === '#' && (index === 0 || /\s/u.test(line[index - 1]))) {
      return line.slice(0, index).trimEnd()
    }
  }
  return line.trimEnd()
}

function scalar(value) {
  if (value.startsWith('"')) return JSON.parse(value)
  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/u.test(value)) throw parserError('Clash 节点的引号无效。')
    return value.slice(1, -1).replace(/''/gu, "'")
  }
  if (/^(?:true|false)$/iu.test(value)) return value.toLowerCase() === 'true'
  if (/^[!&*|>]/u.test(value)) throw parserError('Clash 配置语法不受支持。')
  return value
}

function flowParts(text) {
  const parts = []
  let quote = ''
  let depth = 0
  let start = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote === '"' && char === '\\') {
      index++
    } else if (quote === char) {
      quote = ''
    } else if (!quote) {
      if (char === '"' || char === "'") quote = char
      if (char === '{' || char === '[') depth++
      if (char === '}' || char === ']') depth--
      if (char === ',' && depth === 0) {
        parts.push(text.slice(start, index).trim())
        start = index + 1
      }
      if (depth < 0 || depth > MAX_YAML_DEPTH) throw parserError('Clash 配置结构无效。')
    }
  }
  if (quote || depth) throw parserError('Clash 配置结构无效。')
  const last = text.slice(start).trim()
  if (last) parts.push(last)
  return parts
}

function keyValue(line) {
  const match = /^("(?:[^"\\]|\\.)+"|'(?:[^']|'')+'|[a-z0-9_-]+)\s*:\s*(.*)$/iu.exec(line)
  if (!match) throw parserError('Clash 节点格式无效。')
  return [String(scalar(match[1])), match[2].trim()]
}

function flowValue(value, depth = 0) {
  if (depth > MAX_YAML_DEPTH) throw parserError('Clash 配置层级过多。')
  if (value.startsWith('{') && value.endsWith('}')) {
    return Object.fromEntries(flowParts(value.slice(1, -1)).map((part) => {
      const [key, expression] = keyValue(part)
      return [key, flowValue(expression, depth + 1)]
    }))
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    return flowParts(value.slice(1, -1)).map((part) => flowValue(part, depth + 1))
  }
  if (/^[{[]/u.test(value)) throw parserError('Clash 配置结构无效。')
  return scalar(value)
}

function indentation(line) {
  return /^ */u.exec(line)[0].length
}

function mapping(lines, depth = 0) {
  if (depth > MAX_YAML_DEPTH) throw parserError('Clash 配置层级过多。')
  const fields = Object.create(null)
  const indent = indentation(lines[0])
  for (let index = 0; index < lines.length; index++) {
    if (indentation(lines[index]) !== indent) throw parserError('Clash 配置缩进无效。')
    const [key, expression] = keyValue(lines[index].slice(indent))
    if (expression) {
      fields[key] = flowValue(expression, depth)
      continue
    }
    const nested = []
    while (index + 1 < lines.length && indentation(lines[index + 1]) > indent) {
      nested.push(lines[++index])
    }
    if (nested.length && nested.every((line) => /^ *- /u.test(line))) {
      fields[key] = nested.map((line) => flowValue(line.trimStart().slice(2), depth + 1))
    } else {
      fields[key] = nested.length ? mapping(nested, depth + 1) : ''
    }
  }
  return fields
}

function toNode(proxy) {
  const reality = proxy['reality-opts']
  const ws = proxy['ws-opts']
  const grpc = proxy['grpc-opts']
  const xhttp = proxy['xhttp-opts']
  if (proxy.plugin || proxy['skip-cert-verify']) {
    throw parserError('此 Clash 节点需要额外插件或 TLS 信任配置。')
  }

  return buildNode({
    name: proxy.name, protocol: proxy.type, address: proxy.server, port: proxy.port,
    password: proxy.password, uuid: proxy.uuid, method: proxy.cipher,
    cipher: proxy.cipher, alterId: proxy.alterId, flow: proxy.flow, encryption: proxy.encryption,
    security: reality ? 'reality' : proxy.tls || proxy.type === 'trojan' ? 'tls' : 'none',
    transport: proxy.network, sni: proxy.servername || proxy.sni,
    fingerprint: proxy['client-fingerprint'], publicKey: reality?.['public-key'], shortId: reality?.['short-id'],
    path: ws?.path || xhttp?.path, host: ws?.headers?.Host || ws?.headers?.host || xhttp?.host,
    serviceName: grpc?.['grpc-service-name'] || grpc?.serviceName, mode: xhttp?.mode,
    alpn: proxy.alpn,
  })
}

const rootPattern = /^proxies *: *(.*)$/u

export function hasClashProxies(text) {
  return /^proxies *:/mu.test(text)
}

export function parseClash(text) {
  const lines = text.split(/\r?\n/u).map(uncomment).filter((line) => line.trim())
  const root = lines.findIndex((line) => rootPattern.test(line))
  const expression = rootPattern.exec(lines[root] || '')?.[1]
  const nodes = []
  let skipped = 0
  function accept(parse) {
    try {
      nodes.push(toNode(parse()))
    } catch {
      skipped++
    }
  }

  if (expression) {
    const entries = flowValue(expression)
    if (!Array.isArray(entries)) throw parserError('Clash proxies 必须是节点列表。')
    for (const entry of entries) accept(() => entry)
    return { nodes, skipped }
  }

  let item = []
  let dashIndent
  function finishItem() {
    if (!item.length) return
    accept(() => item[0].trimStart().startsWith('{')
      ? flowValue(item.join(' ').trim())
      : mapping(item))
    item = []
  }
  for (const line of lines.slice(root + 1)) {
    const indent = indentation(line)
    const match = /^( *- +)(.*)$/u.exec(line)
    if (match && (dashIndent === undefined || indent === dashIndent)) {
      finishItem()
      dashIndent = indent
      item = [' '.repeat(match[1].length) + match[2]]
    } else if (dashIndent === undefined || indent <= dashIndent) {
      break
    } else {
      item.push(line)
    }
  }
  finishItem()
  return { nodes, skipped }
}
