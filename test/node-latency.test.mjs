import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises'
import { createNodeLatencyMeasurer, measureNodeLatency } from '../src/xray/node-latency.mjs'

function node(id, address, port) {
  return { id, outbound: { protocol: 'shadowsocks', settings: { servers: [{ address, port, password: 'never-return-this' }] } } }
}

class FixtureSocket extends EventEmitter {
  destroyed = false

  destroy() {
    this.destroyed = true
    queueMicrotask(() => this.emit('close'))
  }
}

test('connects to a configured LAN endpoint and closes without sending any bytes', async t => {
  let transferred = 0
  const socketClosed = Promise.withResolvers()
  const server = createServer(socket => {
    socket.on('data', bytes => { transferred += bytes.length })
    socket.once('close', socketClosed.resolve)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const [result] = await measureNodeLatency([node('lan', '127.0.0.1', server.address().port)])
  assert.equal(result.nodeId, 'lan')
  assert.equal(result.status, 'ok')
  assert.ok(Number.isInteger(result.latencyMs) && result.latencyMs >= 0)
  await socketClosed.promise
  assert.equal(transferred, 0)
})

test('uses pinned dual-stack DNS answers and measures only the TCP phase', async () => {
  let time = 0
  const dns = [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]
  const measure = createNodeLatencyMeasurer({
    now: () => time,
    async lookup(host, options) {
      assert.equal(host, 'node.example')
      assert.deepEqual(options, { all: true, order: 'verbatim' })
      time += 250
      return dns
    },
    connect(options) {
      assert.equal(options.autoSelectFamily, true)
      assert.equal(options.port, 443)
      options.lookup(options.host, { all: true }, (error, addresses) => {
        assert.equal(error, null)
        assert.deepEqual(addresses, dns)
      })
      const socket = new FixtureSocket()
      queueMicrotask(() => { time += 19; socket.emit('connect') })
      return socket
    },
  })
  assert.deepEqual(await measure([node('demo', 'node.example', 443)]), [{ nodeId: 'demo', status: 'ok', latencyMs: 19 }])
})

test('limits active connects to five and retains input order', async () => {
  const active = new Map()
  const order = []
  let highest = 0
  const measure = createNodeLatencyMeasurer({
    connect({ port }) {
      const socket = new FixtureSocket()
      active.set(port, socket)
      order.push(port)
      highest = Math.max(highest, active.size)
      socket.once('close', () => active.delete(port))
      return socket
    },
  })
  const candidates = Array.from({ length: 7 }, (_, index) => node('node-' + index, '127.0.0.1', 4000 + index))
  const pending = measure(candidates)
  assert.deepEqual(order, [4000, 4001, 4002, 4003, 4004])
  active.get(4003).emit('connect')
  await nextTick()
  assert.equal(order.at(-1), 4005)
  active.get(4001).emit('connect')
  await nextTick()
  assert.equal(order.at(-1), 4006)
  for (const socket of active.values()) socket.emit('connect')
  const results = await pending
  assert.equal(highest, 5)
  assert.equal(active.size, 0)
  assert.deepEqual(results.map(result => result.nodeId), candidates.map(item => item.id))
  assert.ok(results.every(result => result.status === 'ok'))
})

test('handles DNS, socket, timeout and invalid endpoint failures without returning implementation details', async () => {
  let timedOut
  const measure = createNodeLatencyMeasurer({
    timeoutMs: 15,
    lookup: () => { throw new Error('secret-hostname.example') },
    connect({ port }) {
      const socket = new FixtureSocket()
      if (port === 5000) queueMicrotask(() => socket.emit('error', new Error('secret-address:5000')))
      else timedOut = socket
      return socket
    },
  })
  const [results] = await Promise.all([measure([
    node('dns', 'hidden.example', 443), node('tcp', '127.0.0.1', 5000),
    node('timeout', '127.0.0.1', 5001), node('invalid', '127.0.0.1', 0),
  ]), delay(30)])
  assert.deepEqual(results, [
    { nodeId: 'dns', status: 'error', latencyMs: null, reason: '节点服务地址无法解析' },
    { nodeId: 'tcp', status: 'error', latencyMs: null, reason: '无法连接节点端口' },
    { nodeId: 'timeout', status: 'error', latencyMs: null, reason: '连接超时' },
    { nodeId: 'invalid', status: 'error', latencyMs: null, reason: '节点服务地址或端口无效' },
  ])
  assert.equal(timedOut.destroyed, true)
})

test('cancellation abandons pending DNS, closes in-flight sockets and leaves queued nodes untouched', async () => {
  const lookupCalls = []
  const sockets = []
  const resolving = Promise.withResolvers()
  const controller = new AbortController()
  const measure = createNodeLatencyMeasurer({
    lookup(host) {
      lookupCalls.push(host)
      return resolving.promise
    },
    connect() {
      const socket = new FixtureSocket()
      sockets.push(socket)
      return socket
    },
  })
  const candidates = Array.from({ length: 9 }, (_, index) =>
    node('node-' + index, index % 2 ? 'unresolved.example' : '127.0.0.1', 4000 + index))
  const pending = measure(candidates, { signal: controller.signal })
  assert.equal(sockets.length, 3)
  assert.equal(lookupCalls.length, 2)
  const stopped = new Error('measurement was cancelled')
  controller.abort(stopped)
  await assert.rejects(pending, stopped)
  assert.ok(sockets.every(socket => socket.destroyed))
  resolving.resolve([{ address: '127.0.0.1', family: 4 }])
  await nextTick()
  assert.equal(sockets.length, 3)
  assert.equal(lookupCalls.length, 2)
  await assert.rejects(measure(candidates, { signal: controller.signal }), stopped)
})
