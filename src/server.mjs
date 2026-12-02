import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { AppError, invalid, publicError } from './errors.mjs'
import { isObject } from './store.mjs'

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles/app.css', ['styles/app.css', 'text/css; charset=utf-8']],
  ['/js/api.js', ['js/api.js', 'text/javascript; charset=utf-8']],
  ['/js/charts.js', ['js/charts.js', 'text/javascript; charset=utf-8']],
  ['/js/main.js', ['js/main.js', 'text/javascript; charset=utf-8']],
  ['/js/views.js', ['js/views.js', 'text/javascript; charset=utf-8']],
])
const securityHeaders = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
}
const maxRequestBytes = 2 * 1024 * 1024 + 4096
const writeMethods = new Set(['POST', 'PATCH', 'DELETE'])

function validateAuthority(req, trustedHosts) {
  try {
    if (!req.headers.host || /[\/\\@\s]/.test(req.headers.host)) throw new Error()
    const address = new URL('http://' + req.headers.host)
    const hostname = address.hostname.replace(/^\[|\]$/g, '')
    if (hostname !== 'localhost' && !isIP(hostname) && !trustedHosts.has(hostname)) throw new Error()
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new Error()
    if (req.headers.origin !== undefined) {
      const origin = new URL(req.headers.origin)
      if (!['http:', 'https:'].includes(origin.protocol) ||
          origin.host.toLowerCase() !== req.headers.host.toLowerCase()) throw new Error()
    }
  } catch { throw new AppError(403, 'ORIGIN_FORBIDDEN', '请从局域网地址或已授权的应用中心入口打开。') }
}

async function body(req) {
  const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  const empty = !req.headers['transfer-encoding'] && Number(req.headers['content-length'] ?? 0) === 0
  if (empty && req.method === 'DELETE') return {}
  if (type !== 'application/json') throw new AppError(415, 'CONTENT_TYPE', '接口只接受 JSON 请求。')
  if (Number(req.headers['content-length'] ?? 0) > maxRequestBytes) {
    req.resume()
    throw new AppError(413, 'BODY_TOO_LARGE', '提交内容超过 2 MiB。')
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > maxRequestBytes) {
      req.resume()
      throw new AppError(413, 'BODY_TOO_LARGE', '提交内容超过 2 MiB。')
    }
    chunks.push(chunk)
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, bytes))
    if (!isObject(parsed)) throw new Error()
    return parsed
  } catch { throw invalid('请提交有效的 JSON 对象。') }
}

function json(res, code, value) {
  const bytes = Buffer.from(JSON.stringify(value))
  res.writeHead(code, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes.length })
  res.end(bytes)
}

function apiRoutes(service) {
  return [
    ['GET', /^status$/, () => service.status()],
    ['GET', /^traffic$/, () => service.traffic()],
    ['GET', /^nodes$/, () => ({ nodes: service.nodes() })],
    ['POST', /^nodes\/import$/, data => service.importNodes(data)],
    ['POST', /^nodes\/latency$/, data => service.latency(data)],
    ['POST', /^nodes\/probe$/, data => service.probe(data)],
    ['POST', /^nodes\/activate-fastest$/, data => service.activateFastest(data)],
    ['POST', /^nodes\/prune-dead$/, data => service.pruneDead(data)],
    ['POST', /^nodes\/rollback$/, () => service.rollback()],
    ['POST', /^nodes\/([^/]+)\/activate$/, (_, id) => service.activate(id)],
    ['PATCH', /^nodes\/([^/]+)$/, (data, id) => service.edit(id, data)],
    ['DELETE', /^nodes\/([^/]+)$/, (_, id) => service.remove(id)],
    ['PATCH', /^proxy$/, data => service.setProxyEnabled(data)],
    ['POST', /^proxy\/test-active$/, data => service.testActive(data)],
    ['GET', /^subscriptions$/, () => ({ subscriptions: service.subscriptions() })],
    ['POST', /^subscriptions$/, data => service.addSubscription(data)],
    ['POST', /^subscriptions\/([^/]+)\/refresh$/, (_, id) => service.refreshSubscription(id)],
    ['PATCH', /^subscriptions\/([^/]+)$/, (data, id) => service.patchSubscription(id, data)],
    ['DELETE', /^subscriptions\/([^/]+)$/, (data, id) => service.removeSubscription(id, data)],
    ['GET', /^routing$/, () => ({ routing: service.routing() })],
    ['PATCH', /^routing$/, data => service.updateRouting(data)],
    ['POST', /^routing\/mode$/, data => service.switchMode(data)],
    ['POST', /^routing\/test$/, data => service.testRoute(data)],
    ['GET', /^guard$/, () => service.guard()],
    ['PATCH', /^guard$/, data => service.patchGuard(data)],
    ['POST', /^xray\/restart$/, () => service.restart()],
    ['GET', /^logs$/, () => ({ lines: service.logs() })],
  ]
}

export function createWebServer({ service, mount = '', trustedHosts = new Set() }) {
  const routes = apiRoutes(service)
  return createServer({ requestTimeout: 25_000, headersTimeout: 10_000, maxHeaderSize: 16_384 }, async (req, res) => {
    try {
      validateAuthority(req, trustedHosts)
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw invalid('请求路径无效。')
      let path = new URL(req.url, 'http://localhost').pathname
      if (mount && path.startsWith(mount + '/')) path = path.slice(mount.length)
      const read = req.method === 'GET' || req.method === 'HEAD'
      if (read && path === '/healthz') {
        const { running, routing } = service.status()
        if (req.method === 'HEAD') return res.writeHead(200, securityHeaders).end()
        return json(res, 200, { ok: true, xrayRunning: running, proxyPort: routing.proxyPort })
      }
      if (read && staticFiles.has(path)) {
        const [file, type] = staticFiles.get(path)
        const bytes = await readFile(new URL('./ui/' + file, import.meta.url))
        res.writeHead(200, { ...securityHeaders, 'Content-Type': type, 'Content-Length': bytes.length })
        return res.end(req.method === 'HEAD' ? undefined : bytes)
      }
      if (path.startsWith('/api/v1/')) {
        const endpoint = path.slice('/api/v1/'.length)
        for (const [method, pattern, handler] of routes) {
          const match = method === req.method && pattern.exec(endpoint)
          if (!match) continue
          const data = writeMethods.has(method) ? await body(req) : {}
          return json(res, 200, await handler(data, match[1]))
        }
      }
      throw new AppError(404, 'NOT_FOUND', '找不到这个页面或接口。')
    } catch (error) {
      if (res.destroyed || res.writableEnded) return
      const fault = publicError(error)
      json(res, fault.status, { error: { code: fault.code, message: fault.message } })
    }
  })
}
