import { once } from 'node:events'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { probeActive, probeNodes } from '../src/xray/prober.mjs'
import { probeTargets, resolveProbeTarget } from '../src/xray/probe-targets.mjs'

const secret = 'fixture-secret'
const host = '127.0.0.1'

function testTlsFor(expectedHost) {
  return ({ socket, servername, rejectUnauthorized, ALPNProtocols }) => {
    assert.equal(servername, expectedHost)
    assert.equal(rejectUnauthorized, true)
    assert.deepEqual(ALPNProtocols, ['http/1.1'])
    setImmediate(() => socket.emit('secureConnect'))
    return socket
  }
}

const acceptTestTls = testTlsFor('api.openai.com')

async function mockProxy(t, handler) {
  const sockets = new Set()
  const server = createServer()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('connect', handler)
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    return new Promise(resolve => server.close(resolve))
  })
  return server.address().port
}

test('probes authenticated nodes in batches of five and preserves result order', async t => {
  const nodes = Array.from({ length: 12 }, (_, pos) => ({ id: 'test' + pos }))
  let highest = 0
  let open = 0
  const port = await mockProxy(t, (request, socket) => {
    open++
    highest = Math.max(highest, open)
    const header = request.headers['proxy-authorization']
    const username = Buffer.from(header.slice('Basic '.length), 'base64').toString()
    const match = /^node_test(\d+):fixture-secret$/.exec(username)
    assert.ok(match)
    assert.equal(request.url, 'api.openai.com:443')
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', bytes => {
      const input = bytes.toString()
      assert.match(input, /^GET \/v1\/models HTTP\/1.1\r\nHost: api.openai.com/)
      assert.doesNotMatch(input, /authorization/i)
      const status = [401, 403, 451, 429][Number(match[1]) % 4]
      setTimeout(() => {
        open--
        socket.end('HTTP/1.1 ' + status + ' Response\r\nContent-Length: 0\r\n\r\n')
      }, 35)
    })
  })
  const results = await probeNodes(nodes, { host, port, secret }, { establishTls: acceptTestTls })
  assert.equal(highest, 5)
  assert.deepEqual(results.map(({ nodeId }) => nodeId), nodes.map(({ id }) => id))
  assert.deepEqual(results.slice(0, 4).map(({ status, statusCode }) => [status, statusCode]), [
    ['ok', 401], ['blocked', 403], ['blocked', 451], ['degraded', 429],
  ])
  assert.ok(results.every(result => result.latencyMs >= 0))
})

test('routes the active test through the public proxy with no credentials and handles timeout or rejection', async t => {
  const port = await mockProxy(t, (request, socket) => {
    assert.equal(request.headers['proxy-authorization'], undefined)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  })
  const timeout = await probeActive(port, { timeoutMs: 50, establishTls: acceptTestTls })
  assert.equal(timeout.status, 'error')
  assert.equal(timeout.reason, '请求超时')
  const wrong = await mockProxy(t, (_, socket) => socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'))
  const rejected = await probeActive(wrong, { establishTls: acceptTestTls })
  assert.equal(rejected.status, 'error')
  assert.equal(rejected.statusCode, 407)
  const [missing] = await probeNodes([{ id: 'test' }], null)
  assert.equal(missing.status, 'error')
  assert.equal(missing.reason, '代理未就绪')
})

test('GitHub probes recognize 2xx and 3xx, without following redirects or treating 401 as success', async t => {
  const codes = [200, 302, 401, 403, 451, 502]
  const nodes = codes.map(code => ({ id: String(code) }))
  const port = await mockProxy(t, (request, socket) => {
    assert.equal(request.url, 'github.com:443')
    const user = Buffer.from(request.headers['proxy-authorization'].slice('Basic '.length), 'base64').toString()
    const [, code] = /^node_(\d+):fixture-secret$/.exec(user)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', bytes => {
      assert.equal(bytes.toString(), 'GET / HTTP/1.1\r\nHost: github.com\r\nConnection: close\r\n\r\n')
      socket.end('HTTP/1.1 ' + code + ' Response\r\nLocation: https://other.example\r\n\r\n')
    })
  })
  const results = await probeNodes(nodes, { host, port, secret }, { target: 'github', establishTls: testTlsFor('github.com') })
  assert.deepEqual(results.map(({ statusCode }) => statusCode), codes)
  assert.deepEqual(results.map(({ status }) => status), ['ok', 'ok', 'degraded', 'blocked', 'blocked', 'degraded'])
})

test('active Cloudflare probe uses its fixed path and SNI with no proxy credentials', async t => {
  const port = await mockProxy(t, (request, socket) => {
    assert.equal(request.url, 'www.cloudflare.com:443')
    assert.equal(request.headers['proxy-authorization'], undefined)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', bytes => {
      assert.equal(bytes.toString(), 'GET /cdn-cgi/trace HTTP/1.1\r\nHost: www.cloudflare.com\r\nConnection: close\r\n\r\n')
      socket.write('HTTP/1.1 20')
      setTimeout(() => socket.end('4 No Content\r\n\r\n'), 10)
    })
  })
  const result = await probeActive(port, { target: 'cloudflare', establishTls: testTlsFor('www.cloudflare.com') })
  assert.equal(result.statusCode, 204)
  assert.equal(result.status, 'ok')
})

test('probe registry is immutable and invalid targets fail before connecting', async t => {
  assert.deepEqual(Object.keys(probeTargets), ['cloudflare', 'github', 'openai'])
  assert.equal(resolveProbeTarget(), probeTargets.openai)
  assert.ok(Object.isFrozen(probeTargets) && Object.values(probeTargets).every(Object.isFrozen))
  const port = await mockProxy(t, () => assert.fail('invalid target initiated a connection'))
  for (const target of ['https://127.0.0.1:9000/private', '__proto__', 'constructor', { id: 'openai' }, null]) {
    const invalid = { code: 'INVALID_INPUT', status: 400, message: '请选择支持的测速目标。' }
    await assert.rejects(probeActive(port, { target }), invalid)
    await assert.rejects(probeNodes([{ id: 'test' }], { host, port, secret }, { target }), invalid)
  }
})

test('bounds the parsed status line and never returns response content', async t => {
  const port = await mockProxy(t, (_request, socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', () => socket.end('HTTP/1.1 401 ' + 'long'.repeat(4096) + secret + '\r\n\r\n'))
  })
  const result = await probeActive(port, { establishTls: acceptTestTls })
  assert.equal(result.status, 'error')
  assert.equal(result.reason, '测速响应格式无法识别')
  assert.ok(!JSON.stringify(result).includes(secret))
})
