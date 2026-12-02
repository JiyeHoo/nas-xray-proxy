import { Agent, request } from 'node:http'
import { connect as connectTls } from 'node:tls'
import { performance } from 'node:perf_hooks'
import { loopback, nodeTag, validPort } from './compiler.mjs'
import { resolveProbeTarget } from './probe-targets.mjs'

const concurrency = 5
const localAgent = new Agent({ keepAlive: false })
const maxStatusLine = 4096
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

function classify(statusCode, target) {
  if (statusCode === 403 || statusCode === 451) return 'blocked'
  if (target.id === 'openai' ? statusCode === 401 : statusCode >= 200 && statusCode < 400) return 'ok'
  return 'degraded'
}

function probe(port, authorization, target, { timeoutMs = 8000, establishTls = connectTls }) {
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
      finish({ status: 'error', reason: 'TLS 隧道未完成' })
    }

    const authority = target.host + ':443'
    const headers = { Host: authority }
    if (authorization) headers['Proxy-Authorization'] = authorization
    proxyRequest = request({ hostname: loopback, port, method: 'CONNECT', path: authority, agent: localAgent, headers })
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
        secure = establishTls({ socket, servername: target.host, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'] })
      } catch {
        tunnelError()
        return
      }
      secure.once('error', tunnelError)
      secure.once('end', tunnelError)
      secure.once('close', tunnelError)
      secure.once('secureConnect', () => {
        if (settled) return
        let partial = ''
        secure.on('data', chunk => {
          partial += chunk.subarray(0, maxStatusLine + 2 - partial.length).toString('latin1')
          const end = partial.indexOf('\r\n')
          if (end < 0 && partial.length < maxStatusLine + 2) return
          const match = end >= 0 && /^HTTP\/1\.[01] ([2-5]\d\d)(?: |$)/.exec(partial.slice(0, end))
          if (!match) {
            finish({ status: 'error', reason: '测速响应格式无法识别' })
            return
          }
          const statusCode = Number(match[1])
          finish({ status: classify(statusCode, target), statusCode })
        })
        secure.write('GET ' + target.path + ' HTTP/1.1\r\nHost: ' + target.host + '\r\nConnection: close\r\n\r\n')
      })
    })
    proxyRequest.end()
  })
}

export async function probeActive(port, options = {}) {
  const target = resolveProbeTarget(options.target)
  return schedule(() => probe(port, undefined, target, options))
}

export async function probeNodes(nodes, endpoint, options = {}) {
  const target = resolveProbeTarget(options.target)
  return Promise.all(nodes.map(async ({ id }) => {
    const authorization = endpoint?.secret
      ? 'Basic ' + Buffer.from(nodeTag(id) + ':' + endpoint.secret).toString('base64')
      : undefined
    const result = await schedule(() => probe(authorization ? endpoint.port : undefined, authorization, target, options))
    return { nodeId: id, ...result }
  }))
}
