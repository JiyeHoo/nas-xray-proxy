import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request } from 'node:http'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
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
const config = JSON.parse(readFileSync(process.argv.at(-1)))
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
