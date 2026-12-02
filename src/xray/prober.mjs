import { Agent, request } from 'node:http'
import { isIP } from 'node:net'
import { connect as connectTls } from 'node:tls'
import { performance } from 'node:perf_hooks'
import { loopback, nodeTag, validPort } from './compiler.mjs'
import { resolveProbeTarget } from './probe-targets.mjs'

const concurrency = 5
const localAgent = new Agent({ keepAlive: false })
const maxResponseHeaders = 16 * 1024
const maxTraceBytes = 2048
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

export function maskExitIp(ip) {
  const type = isIP(ip)
  if (type === 4) return ip.split('.').slice(0, 2).join('.') + '.*.*'
  if (type !== 6 || ip.includes('%')) return undefined
  // URL normalizes IPv4-mapped and compressed IPv6 forms into hexadecimal.
  const hostname = new URL('http://[' + ip + ']').hostname.slice(1, -1)
  const [left, right] = hostname.split('::')
  const prefix = left ? left.split(':') : []
  const suffix = right ? right.split(':') : []
  const groups = right === undefined ? prefix : [...prefix, ...Array(8 - prefix.length - suffix.length).fill('0'), ...suffix]
  return groups.slice(0, 2).join(':') + '::*'
}

function traceDetails(body, truncated) {
  const pairs = body.toString('utf8').split(/\r?\n/u)
  if (truncated) pairs.pop()
  const region = pairs.find(line => line.startsWith('loc='))?.slice(4)
  const ip = pairs.find(line => line.startsWith('ip='))?.slice(3)
  const exitIpMasked = ip && maskExitIp(ip)
  return {
    ...(/^[A-Z]{2}$/u.test(region) && { region }),
    ...(exitIpMasked && { exitIpMasked }),
  }
}

function probe(port, authorization, target, { timeoutMs = 8000, establishTls = connectTls, signal }) {
  const cancelled = { status: 'error', reason: '测速已取消' }
  if (signal?.aborted) return Promise.resolve({ ...cancelled, latencyMs: 0 })
  const started = performance.now()
  if (!validPort(port)) return Promise.resolve({ status: 'error', latencyMs: 0, reason: '代理未就绪' })
  return new Promise(resolve => {
    let socket
    let secure
    let proxyRequest
    let originRequest
    let responseResult
    let settled = false
    const timeout = setTimeout(() => finish(responseResult || { status: 'error', reason: '请求超时' }), timeoutMs)
    const abort = () => finish(cancelled)
    signal?.addEventListener('abort', abort, { once: true })

    function finish(result) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
      originRequest?.destroy()
      secure?.destroy()
      socket?.destroy()
      proxyRequest?.destroy()
      resolve({ latencyMs: Math.round(performance.now() - started), ...result })
    }

    function networkError() {
      finish({ status: 'error', reason: '无法连接本机代理' })
    }

    function tunnelError() {
      finish(responseResult || { status: 'error', reason: 'TLS 隧道未完成' })
    }

    function receive(res) {
      const { statusCode } = res
      responseResult = { status: classify(statusCode, target), statusCode, latencyMs: Math.round(performance.now() - started) }
      const encoding = res.headers['content-encoding']
      if (target.id !== 'cloudflare' || statusCode !== 200 || (encoding && encoding !== 'identity')) {
        finish(responseResult)
        return
      }
      let size = 0
      const chunks = []
      const declaredLength = Number(res.headers['content-length'])
      function finishTrace(truncated) {
        finish({ ...responseResult, ...traceDetails(Buffer.concat(chunks, size), truncated) })
      }
      res.on('data', chunk => {
        const part = chunk.subarray(0, maxTraceBytes - size)
        chunks.push(part)
        size += part.length
        if (size === maxTraceBytes) finishTrace(size !== declaredLength)
      })
      res.once('end', () => finishTrace(false))
      res.once('error', () => finish(responseResult))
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
        // The origin request reuses the established TLS socket. Node's HTTP parser
        // handles interim responses, header boundaries and chunked framing.
        socket.removeListener('error', tunnelError)
        secure.removeListener('error', tunnelError)
        secure.removeListener('end', tunnelError)
        secure.removeListener('close', tunnelError)
        originRequest = request({
          host: target.host, method: 'GET', path: target.path, createConnection: () => secure,
          maxHeaderSize: maxResponseHeaders,
          headers: {
            Host: target.host, Connection: 'close',
            ...(target.id === 'cloudflare' && { 'Accept-Encoding': 'identity' }),
          },
        }, receive)
        originRequest.once('error', () => finish(responseResult || { status: 'error', reason: '测速响应格式无法识别' }))
        originRequest.end()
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
