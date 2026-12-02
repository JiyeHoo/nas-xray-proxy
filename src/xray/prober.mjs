import { request } from 'node:http'
import { connect as connectTls } from 'node:tls'
import { performance } from 'node:perf_hooks'
import { loopback, nodeTag, probeHost, validPort } from './compiler.mjs'

const concurrency = 5
const waiting = []
let running = 0

function next() {
  while (running < concurrency && waiting.length) {
    const { resolve, probe } = waiting.shift()
    running++
    Promise.resolve().then(probe).then(resolve, () => {
      resolve({ status: 'error', latencyMs: 0, reason: '无法发起连通性检测' })
    }).finally(() => { running--; next() })
  }
}

function schedule(probe) {
  return new Promise(resolve => {
    waiting.push({ resolve, probe })
    next()
  })
}

function classify(statusCode) {
  if (statusCode === 401) return 'ok'
  if (statusCode === 403 || statusCode === 451) return 'blocked'
  return 'degraded'
}

function probe(port, authorization, { timeoutMs = 8000, establishTls = connectTls } = {}) {
  const started = performance.now()
  if (!validPort(port)) return Promise.resolve({ status: 'error', latencyMs: 0, reason: '代理未就绪' })
  return new Promise(resolve => {
    let socket
    let secure
    let proxyRequest
    let settled = false
    const timeout = setTimeout(() => finish({ status: 'error', reason: '请求超时' }), timeoutMs)

    function finish(result) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      secure?.destroy()
      socket?.destroy()
      proxyRequest?.destroy()
      resolve({ ...result, latencyMs: Math.round(performance.now() - started) })
    }

    function networkError() {
      finish({ status: 'error', reason: '无法连接本机代理' })
    }

    function tunnelError() {
      finish({ status: 'error', reason: 'OpenAI TLS 隧道未完成' })
    }

    const authority = probeHost + ':443'
    const headers = { Host: authority }
    if (authorization) headers['Proxy-Authorization'] = authorization
    proxyRequest = request({ hostname: loopback, port, method: 'CONNECT', path: authority, agent: false, headers })
    proxyRequest.once('error', networkError)
    proxyRequest.once('connect', (response, tunnel, head) => {
      socket = tunnel
      socket.once('error', tunnelError)
      if (settled) { socket.destroy(); return }
      if (response.statusCode !== 200) {
        finish({ status: 'error', reason: '代理拒绝 CONNECT', statusCode: response.statusCode })
        return
      }
      if (head.length) socket.unshift(head)
      try {
        secure = establishTls({ socket, servername: probeHost, rejectUnauthorized: true })
      } catch {
        tunnelError()
        return
      }
      secure.once('error', tunnelError)
      secure.once('end', tunnelError)
      secure.once('close', tunnelError)
      secure.once('secureConnect', () => {
        secure.write('GET /v1/models HTTP/1.1\r\nHost: ' + probeHost + '\r\nConnection: close\r\n\r\n')
      })
      let partial = ''
      secure.on('data', chunk => {
        partial += chunk.toString('latin1')
        const end = partial.indexOf('\r\n')
        if (end < 0 && partial.length <= 4096) return
        const match = end >= 0 && end <= 4096 && /^HTTP\/1\.[01] ([2-5]\d\d)(?: |$)/.exec(partial.slice(0, end))
        if (!match) {
          finish({ status: 'error', reason: 'OpenAI 响应格式无法识别' })
          return
        }
        const statusCode = Number(match[1])
        finish({ status: classify(statusCode), statusCode })
      })
    })
    proxyRequest.end()
  })
}

export function probeActive(port, options) {
  return schedule(() => probe(port, undefined, options))
}

export async function probeNodes(nodes, endpoint, options) {
  return Promise.all(nodes.map(async ({ id }) => {
    const authorization = endpoint?.secret
      ? 'Basic ' + Buffer.from(nodeTag(id) + ':' + endpoint.secret).toString('base64')
      : undefined
    const result = await schedule(() => probe(authorization ? endpoint.port : undefined, authorization, options))
    return { nodeId: id, ...result }
  }))
}
