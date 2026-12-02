import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request } from 'node:http'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createStore } from '../src/store.mjs'
import { createXrayManager } from '../src/xray/manager.mjs'

const host = '127.0.0.1'
const managedCode = new URL('../src/xray/manager.mjs', import.meta.url).href
const fakeXray = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:net')
if (process.argv[2] === 'version') {
  console.log('Xray 26.11.9 (test)')
  process.exit()
}
const config = JSON.parse(readFileSync(process.argv.at(-1) === 'stdin:' ? 0 : process.argv.at(-1)))
const labels = config.outbounds.map(outbound => outbound.settings?.label)
if (process.argv.includes('-test')) {
  if (labels.includes('invalid')) console.error('secret-password')
  process.exit(labels.includes('invalid') ? 11 : 0)
}
if (labels.includes('fail-start')) process.exit(12)
writeFileSync('fixture.pid', String(process.pid))
for (const inbound of config.inbounds) createServer(socket => socket.end()).listen(inbound.port, inbound.listen)
`

async function listen(server) {
  server.listen(0, host)
  await once(server, 'listening')
  return server.address().port
}

async function unusedPort() {
  const server = createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}

function node(id, label) {
  return { id, name: id, outbound: { protocol: 'shadowsocks', settings: {
    label, servers: [{ address: 'example.org', port: 443, method: 'aes-256-gcm', password: 'secret-password' }],
  } } }
}

async function fixture(t, useReal = false) {
  const home = await mkdtemp(join(tmpdir(), 'nas-xray-manager-'))
  const binary = useReal ? process.env.XRAY_TEST_BINARY : join(home, 'xray-fixture')
  if (!useReal) await writeFile(binary, fakeXray, { mode: 0o700 })
  t.after(() => rm(home, { recursive: true, force: true }))
  const proxyPort = await unusedPort()
  const socksPort = await unusedPort()
  return { home, binary, state: {
    nodes: [node('one', 'ok')], activeNodeId: 'one', previousNodeId: null,
    routing: { proxyPort, socksPort, socksEnabled: false, mode: 'domains', groups: ['openai'], domains: [], unmatched: 'reject' },
  } }
}

function connect(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host, port })
    socket.once('error', () => resolve(false))
    socket.once('connect', () => { socket.destroy(); resolve(true) })
  })
}

test('checks candidate before stopping current process and rejects ports owned by other processes', async t => {
  const { home, binary, state } = await fixture(t)
  const manager = createXrayManager({ home, binary, managementPort: 3092 })
  t.after(() => manager.stop())
  const unrelated = createServer(socket => socket.end())
  const occupied = await listen(unrelated)
  t.after(() => new Promise(resolve => unrelated.close(resolve)))
  await manager.start(state)
  assert.deepEqual(manager.status(), { running: true, version: '26.11.9' })
  assert.equal((await stat(join(home, 'xray.config.json'))).mode & 0o777, 0o600)
  const pid = await readFile(join(home, 'fixture.pid'), 'utf8')
  const persist = () => assert.fail('invalid candidate must not persist')
  await assert.rejects(manager.apply({ ...state, nodes: [node('one', 'invalid')] }, state, persist), { code: 'XRAY_CONFIG_REJECTED' })
  await assert.rejects(manager.apply({ ...state, routing: { ...state.routing, proxyPort: occupied } }, state, persist),
    { code: 'XRAY_PORT_UNAVAILABLE' })
  await assert.rejects(manager.apply({ ...state, routing: { ...state.routing, proxyPort: 10808 } }, state, persist),
    { code: 'XRAY_INVALID_PORT' })
  assert.equal(await readFile(join(home, 'fixture.pid'), 'utf8'), pid)
  assert.equal(await connect(occupied), true)
  assert.equal(await connect(state.routing.proxyPort), true)
  assert.doesNotMatch(JSON.stringify(manager.logs()), /secret-password/)
  await manager.stop()
  assert.equal(await connect(state.routing.proxyPort), false)
  assert.equal(await connect(occupied), true)
})

test('restores prior config after a startup or persistence failure', async t => {
  const { home, binary, state } = await fixture(t)
  const manager = createXrayManager({ home, binary, managementPort: 3092 })
  t.after(() => manager.stop())
  await manager.start(state)
  const candidate = { ...state, nodes: [node('two', 'fail-start')], activeNodeId: 'two' }
  await assert.rejects(manager.apply(candidate, state, () => assert.fail('failed startup must not persist')),
    { code: 'XRAY_ROLLED_BACK' })
  assert.equal(manager.status().running, true)
  const config = async () => JSON.parse(await readFile(join(home, 'xray.config.json'), 'utf8'))
  assert.equal((await config()).outbounds.at(-1).tag, 'node_one')
  const working = { ...candidate, nodes: [node('two', 'ok')] }
  await assert.rejects(manager.apply(working, state, async value => {
    assert.equal(value, working)
    assert.equal(manager.status().running, true)
    assert.equal((await config()).outbounds.at(-1).tag, 'node_two')
    throw new Error('state write failed')
  }), { code: 'XRAY_ROLLED_BACK' })
  assert.equal((await config()).outbounds.at(-1).tag, 'node_one')
  assert.equal(manager.status().running, true)
  await manager.apply(working, state, async value => assert.equal(value, working))
  assert.equal((await config()).outbounds.at(-1).tag, 'node_two')
  assert.equal(manager.status().running, true)
})

test('cleans up its Xray after abrupt termination of the management process', async t => {
  const { home, binary, state } = await fixture(t)
  const code = `import { createXrayManager } from ${JSON.stringify(managedCode)};
    const manager = createXrayManager(${JSON.stringify({ home, binary })});
    await manager.start(${JSON.stringify(state)});
    process.send('ready');`
  const app = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  t.after(() => { if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL') })
  await once(app, 'message')
  assert.equal(await connect(state.routing.proxyPort), true)
  app.kill('SIGKILL')
  await once(app, 'exit')
  for (let attempts = 0; attempts < 100 && await connect(state.routing.proxyPort); attempts++) await delay(25)
  assert.equal(await connect(state.routing.proxyPort), false)
})

test('single-use probes do not touch primary configuration or listeners and release the port on callback failure', async t => {
  const { home, binary, state } = await fixture(t)
  const manager = createXrayManager({ home, binary, managementPort: 3092 })
  t.after(() => manager.close())
  const businessConfig = join(home, 'xray.config.json')
  await writeFile(businessConfig, 'business config must stay untouched', { mode: 0o600 })
  let probePort
  const rejected = new Error('fixture rejects callback')
  await assert.rejects(manager.withProbeEndpoint(state.nodes, async (endpoint, signal) => {
    probePort = endpoint.port
    assert.equal(endpoint.host, host)
    assert.equal(signal.aborted, false)
    assert.equal(Buffer.from(endpoint.secret, 'base64url').length, 32)
    assert.equal(await connect(probePort), true)
    assert.equal(await connect(state.routing.proxyPort), false)
    assert.equal(await connect(state.routing.socksPort), false)
    assert.equal(manager.status().running, false)
    assert.equal(manager.probeEndpoint(), null)
    throw rejected
  }, { excludePorts: [state.routing.proxyPort, state.routing.socksPort] }), rejected)
  assert.equal(await connect(probePort), false)
  assert.equal(await readFile(businessConfig, 'utf8'), 'business config must stay untouched')
})

test('temporary probe worker exit and application shutdown cancel the callback', async t => {
  const { home, binary, state } = await fixture(t)
  const manager = createXrayManager({ home, binary, managementPort: 3092 })
  t.after(() => manager.close())
  let probePort
  await assert.rejects(manager.withProbeEndpoint(state.nodes, async (endpoint, signal) => {
    probePort = endpoint.port
    const pid = Number(await readFile(join(home, 'fixture.pid'), 'utf8'))
    const aborted = once(signal, 'abort')
    process.kill(pid, 'SIGTERM')
    await aborted
    assert.equal(signal.aborted, true)
  }), { code: 'PROBE_UNAVAILABLE' })
  assert.equal(await connect(probePort), false)

  const { promise: ready, resolve: begin } = Promise.withResolvers()
  const pending = manager.withProbeEndpoint(state.nodes, async (endpoint, signal) => {
    const aborted = once(signal, 'abort')
    begin(endpoint.port)
    await aborted
    assert.equal(signal.aborted, true)
  })
  const rejected = assert.rejects(pending, { code: 'PROBE_UNAVAILABLE' })
  probePort = await ready
  assert.equal(await connect(probePort), true)
  await manager.close()
  await rejected
  assert.equal(await connect(probePort), false)
})

test('the primary can start during a single-use probe and abrupt parent exit reaps the probe', async t => {
  const { home, binary, state } = await fixture(t)
  const code = `import { createXrayManager } from ${JSON.stringify(managedCode)};
    const manager = createXrayManager(${JSON.stringify({ home, binary })});
    const state = ${JSON.stringify(state)};
    await manager.withProbeEndpoint(state.nodes, async ({ port }) => {
      await manager.start(state);
      process.send({ port, primaryPort: manager.probeEndpoint().port });
      await new Promise(() => {});
    }, { excludePorts: [state.routing.proxyPort, state.routing.socksPort] });`
  const app = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  t.after(() => { if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL') })
  const [{ port, primaryPort }] = await once(app, 'message', { signal: AbortSignal.timeout(5_000) })
  assert.notEqual(port, primaryPort)
  assert.equal(await connect(state.routing.proxyPort), true)
  assert.equal(await connect(port), true)
  app.kill('SIGKILL')
  await once(app, 'exit')
  for (let attempts = 0; attempts < 100 && await connect(port); attempts++) await delay(25)
  assert.equal(await connect(port), false)
})

test('official Xray accepts the transient stdin config and requires probe authentication', {
  skip: !process.env.XRAY_TEST_BINARY,
}, async t => {
  const { home, binary, state } = await fixture(t, true)
  const manager = createXrayManager({ home, binary, managementPort: 3092 })
  t.after(() => manager.close())
  const port = await manager.withProbeEndpoint(state.nodes, async (endpoint, signal) => {
    assert.equal(existsSync(join(home, 'xray.config.json')), false)
    assert.equal(manager.status().running, false)
    const status = await new Promise((resolve, reject) => {
      const req = request({ host, port: endpoint.port, method: 'CONNECT', path: 'api.openai.com:443', agent: false,
        signal: AbortSignal.timeout(2500), headers: { Host: 'api.openai.com:443' } })
      req.once('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode) })
      req.once('error', reject)
      req.end()
    })
    assert.equal(status, 407)
    assert.equal(signal.aborted, false)
    return endpoint.port
  }, { excludePorts: [state.routing.proxyPort, state.routing.socksPort] })
  assert.equal(await connect(port), false)
  assert.equal(await connect(state.routing.proxyPort), false)
})

test('starts an empty official Xray instance and enables a probe after importing a node', {
  skip: !process.env.XRAY_TEST_BINARY,
}, async t => {
  const { home, binary, state } = await fixture(t, true)
  const manager = createXrayManager({ home, binary, managementPort: 3092 })
  t.after(() => manager.stop())
  const empty = { ...state, nodes: [], activeNodeId: null }
  await manager.start(empty)
  assert.equal(manager.status().running, true)
  assert.equal(manager.probeEndpoint(), null)
  await manager.apply(state, empty, async () => {})
  const { port, secret } = manager.probeEndpoint()
  assert.equal(await connect(port), true)
  assert.equal(Buffer.from(secret, 'base64url').length, 32)
})

const geoDirectory = process.env.XRAY_TEST_BINARY && dirname(realpathSync(process.env.XRAY_TEST_BINARY))
test('loads packaged Geo assets from the Xray binary directory, outside the user data directory', {
  skip: !geoDirectory || ['geoip.dat', 'geosite.dat'].some(asset => !existsSync(join(geoDirectory, asset))),
}, async t => {
  const { home, binary, state } = await fixture(t, true)
  const manager = createXrayManager({ home, binary, managementPort: 3092 })
  t.after(() => manager.stop())
  const bypass = { ...state, routing: { ...state.routing, mode: 'bypass-cn' } }
  await manager.start(bypass)
  assert.equal(manager.status().running, true)
  assert.equal(await connect(state.routing.proxyPort), true)
  const config = JSON.parse(await readFile(join(home, 'xray.config.json'), 'utf8'))
  assert.equal(config.routing.domainStrategy, 'IPOnDemand')
})

test('reads real business bytes through the pinned StatsService listener', {
  skip: !process.env.XRAY_TEST_BINARY,
}, async t => {
  const { home, binary, state } = await fixture(t, true)
  const manager = createXrayManager({ home, binary, managementPort: 3092 })
  t.after(() => manager.stop())
  const http = createHttpServer((_req, res) => res.end('x'.repeat(4096)))
  const receiverPort = await listen(http)
  t.after(() => new Promise(resolve => http.close(resolve)))
  await manager.start({ ...state, routing: { ...state.routing, mode: 'direct' } })
  await new Promise((resolve, reject) => {
    const target = `${host}:${receiverPort}`
    const req = request({ host, port: state.routing.proxyPort, path: `http://${target}/`, headers: { Host: target },
      agent: false, signal: AbortSignal.timeout(2000) }, res => { res.resume(); res.once('end', resolve) })
    req.once('error', reject)
    req.end()
  })
  const sample = await manager.traffic()
  assert.equal(sample.supported, true)
  assert.equal(sample.running, true)
  assert.ok(sample.totalDownBytes >= 4096)
  assert.ok(sample.totalUpBytes > 0)
  assert.equal(sample.series.length, 1)
  assert.equal(manager.trafficStatus().statsSupported, true)
  await manager.stop()
  assert.equal((await manager.traffic()).running, false)
})

test('CLI restart keeps proxy listeners closed after disable, including when the old port is occupied', {
  skip: !process.env.XRAY_TEST_BINARY, timeout: 20_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'nas-xray-toggle-'))
  const ports = new Set()
  while (ports.size < 3) ports.add(await unusedPort())
  const [managementPort, proxyPort, socksPort] = ports
  const options = { managementPort, proxyPort }
  const store = createStore(home, options)
  store.save({ ...store.initial, routing: { ...store.initial.routing, mode: 'direct', socksEnabled: true, socksPort } })
  const origin = 'http://' + host + ':' + managementPort
  const entrypoint = fileURLToPath(new URL('../bin/xray-proxy', import.meta.url))
  const blocker = createServer(socket => socket.end())
  let child
  let closed

  async function stopApp() {
    if (!child) return
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    const force = setTimeout(() => child?.kill('SIGKILL'), 3_500).unref()
    try { await closed } finally { clearTimeout(force); child = null }
  }
  async function closeBlocker() {
    if (blocker.listening) await new Promise(resolve => blocker.close(resolve))
  }
  t.after(async () => {
    await stopApp()
    await closeBlocker()
    await rm(home, { recursive: true, force: true })
  })

  async function startApp() {
    child = spawn(process.execPath, [entrypoint, '--home', home, '--port', String(managementPort),
      '--xray', process.env.XRAY_TEST_BINARY], { stdio: ['ignore', 'ignore', 'pipe'] })
    closed = once(child, 'close')
    let errors = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk })
    for (let attempt = 0; attempt < 150; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Fixture startup failed: ' + errors)
      try {
        const response = await fetch(origin + '/healthz', { signal: AbortSignal.timeout(200) })
        if (response.ok) return response.json()
      } catch {}
      await delay(40)
    }
    throw new Error('Fixture management server did not start: ' + errors)
  }
  async function api(path, enabled) {
    const response = await fetch(origin + '/api/v1/' + path, {
      signal: AbortSignal.timeout(8_000),
      ...(enabled === undefined ? {} : {
        method: 'PATCH', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      }),
    })
    return [response.status, await response.json()]
  }

  assert.equal((await startApp()).xrayRunning, true)
  assert.equal((await api('status'))[1].proxyEnabled, true)
  for (const port of [proxyPort, socksPort]) assert.equal(await connect(port), true)
  const [disabledCode, disabled] = await api('proxy', false)
  assert.equal(disabledCode, 200)
  assert.equal(disabled.proxyEnabled, false)
  assert.equal(disabled.running, false)
  assert.equal(disabled.routing.socksEnabled, true)
  for (const port of [proxyPort, socksPort]) assert.equal(await connect(port), false)
  assert.equal((await fetch(origin + '/')).status, 200)
  await stopApp()

  // The manager can still boot and serve its UI with the configured proxy port
  // owned by an unrelated listener. An attempted enable must not touch it.
  blocker.listen(proxyPort, host)
  await once(blocker, 'listening')
  assert.equal((await startApp()).xrayRunning, false)
  const [, rebooted] = await api('status')
  assert.equal(rebooted.proxyEnabled, false)
  assert.equal(rebooted.routing.mode, 'direct')
  assert.equal(await connect(socksPort), false)
  const [failedCode, failure] = await api('proxy', true)
  assert.equal(failedCode, 409)
  assert.equal(failure.error.code, 'XRAY_PORT_UNAVAILABLE')
  assert.equal((await api('status'))[1].proxyEnabled, false)
  assert.equal(createStore(home, options).initial.proxyEnabled, false)
  assert.equal(await connect(proxyPort), true)
  assert.equal(await connect(socksPort), false)
  await closeBlocker()
  const [enabledCode, enabled] = await api('proxy', true)
  assert.equal(enabledCode, 200)
  assert.equal(enabled.proxyEnabled, true)
  assert.equal(enabled.running, true)
  for (const port of [proxyPort, socksPort]) assert.equal(await connect(port), true)
})
