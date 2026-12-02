import { once } from 'node:events'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { probeActive, probeNodes } from '../src/xray/prober.mjs'

const secret = 'fixture-secret'
const host = '127.0.0.1'

function acceptTestTls({ socket, servername, rejectUnauthorized }) {
  assert.equal(servername, 'api.openai.com')
  assert.equal(rejectUnauthorized, true)
  setImmediate(() => socket.emit('secureConnect'))
  return socket
}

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
