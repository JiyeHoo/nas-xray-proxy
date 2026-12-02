import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store.mjs'
import { createService } from '../src/service.mjs'
import { createWebServer } from '../src/server.mjs'
import { parseManual } from '../src/parsers/index.mjs'

const pass = 'synthetic-password-not-for-output'
const subscription = 'https://example.com/feed?token=synthetic-subscription-secret'
const sample = (name, address) => ({ protocol: 'shadowsocks', name, address, port: 443, method: 'aes-256-gcm', password: pass })

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'proxy-api-'))
  const store = createStore(directory, { managementPort: 3092 })
  let candidateCount = 0
  let restartCount = 0
  let shouldFail = false
  let remote = parseManual(sample('测试订阅节点', 'proxy1.example.com'))
  const manager = {
    status: () => ({ running: true, version: '26.11.9' }),
    probeEndpoint: () => ({ host: '127.0.0.1', port: 32123, secret: pass }),
    async restart() { restartCount++ },
    async apply(candidate, previous, persist) {
      candidateCount++
      if (shouldFail) throw Object.assign(new Error(pass), { status: 502, code: 'XRAY_START_FAILED' })
      persist(candidate)
    },
  }
  const service = createService({ store, manager, managementPort: 3092,
    loadSubscription: async () => remote,
    probeCandidates: async (nodes, endpoint, { target }) => nodes.map(({ id }) => (
      { nodeId: id, status: 'ok', statusCode: target === 'openai' ? 401 : 200, latencyMs: 20 }
    )),
    probeCurrent: async (port, { target }) => target === 'openai'
      ? { status: 'blocked', statusCode: 403, latencyMs: 32 }
      : { status: 'ok', statusCode: 200, latencyMs: 21 },
  })
  const server = createWebServer({ service, mount: '/openclaw/apps/xray-proxy' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + server.address().port
  async function api(path, method = 'GET', body, headers = {}) {
    const response = await fetch(base + '/openclaw/apps/xray-proxy/api/v1/' + path, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return [response.status, await response.json()]
  }
  return { api, base, directory, setRemote: value => { remote = value },
    fail: value => { shouldFail = value }, applies: () => candidateCount, restarts: () => restartCount }
}

test('mount, health, imports, edits, real-exit test, activation, rollback and restart', async t => {
  const { api, base, directory, fail, applies, restarts } = await setup(t)
  const root = base + '/openclaw/apps/xray-proxy/'
  const page = await fetch(root)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.doesNotMatch(await page.text(), /(?:href|src)="\/(?!\/)/)
  assert.equal((await fetch(root + 'styles/app.css')).status, 200)
  assert.equal((await fetch(root + 'js/main.js')).status, 200)
  assert.deepEqual(await (await fetch(base + '/healthz')).json(), { ok: true, xrayRunning: true, proxyPort: 10820 })
  assert.equal((await api('proxy/test-active', 'POST', {}))[0], 409)

  for (const fields of [sample('台北 A', 'alpha.example.com'), sample('备用 B', 'beta.example.com')]) {
    assert.deepEqual(await api('nodes/import', 'POST', { mode: 'manual', fields }), [200, { added: 1, skipped: 0 }])
  }
  const [, { nodes: [first, second] }] = await api('nodes')
  assert.equal(first.protocol, 'shadowsocks')
  assert.doesNotMatch(JSON.stringify(first), /alpha\.example\.com|synthetic-password/)
  assert.equal((await api('nodes/' + first.id, 'PATCH', { fields: { name: '新名称', password: '' } }))[0], 200)
  const before = applies()
  const [, probe] = await api('nodes/probe', 'POST', { ids: [] })
  assert.equal(probe.results.length, 2)
  assert.equal(probe.results[0].statusCode, 401)
  assert.equal(applies(), before)

  assert.equal((await api('nodes/' + first.id + '/activate', 'POST', {}))[1].activeNodeName, '新名称')
  assert.equal((await api('nodes/' + first.id, 'DELETE'))[0], 409)
  assert.equal((await api('proxy/test-active', 'POST', {}))[1].result.status, 'blocked')
  await api('routing', 'PATCH', { mode: 'domains', groups: [], unmatched: 'direct' })
  assert.equal((await api('proxy/test-active', 'POST', {}))[0], 409)
  await api('routing', 'PATCH', { groups: ['openai'], unmatched: 'reject' })
  fail(true)
  const [error, response] = await api('nodes/' + second.id + '/activate', 'POST', {})
  assert.equal(error, 502)
  assert.doesNotMatch(JSON.stringify(response), /synthetic-password/)
  assert.equal((await api('status'))[1].activeNodeId, first.id)
  fail(false)
  assert.equal((await api('nodes/' + second.id + '/activate', 'POST', {}))[1].activeNodeId, second.id)
  assert.equal((await api('nodes/rollback', 'POST', {}))[1].activeNodeId, first.id)
  assert.equal((await api('nodes/' + second.id, 'DELETE'))[0], 200)
  assert.equal((await api('xray/restart', 'POST', {}))[0], 200)
  assert.equal(restarts(), 1)
  assert.doesNotMatch(JSON.stringify((await api('logs'))[1]), /synthetic-password/)
  assert.equal((await stat(join(directory, 'state.json'))).mode & 0o777, 0o600)
  const disk = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'))
  assert.equal(disk.activeNodeId, first.id)
  assert.equal(disk.nodes[0].outbound.settings.servers[0].password, pass)
})

test('subscription refresh keeps selected nodes and redacts its URL', async t => {
  const { api, setRemote } = await setup(t)
  assert.equal((await api('subscriptions', 'POST', { name: '测试', url: 'http://example.com' }))[0], 400)
  const [, { id }] = await api('subscriptions', 'POST', { name: '测试', url: subscription })
  const [, { nodes: [initial] }] = await api('nodes')
  await api('nodes/' + initial.id + '/activate', 'POST', {})
  setRemote(parseManual(sample('替换节点', 'proxy2.example.com')))
  assert.equal((await api('subscriptions/' + id + '/refresh', 'POST', {}))[1].retained, 1)
  setRemote({ nodes: [], skipped: 1 })
  assert.equal((await api('subscriptions/' + id + '/refresh', 'POST', {}))[0], 422)
  const [, listed] = await api('subscriptions')
  assert.equal(listed.subscriptions[0].retainedCount, 1)
  assert.doesNotMatch(JSON.stringify(listed), /synthetic-subscription-secret|example\.com/)
  assert.equal((await api('subscriptions/' + id, 'DELETE'))[0], 200)
  const [, { nodes }] = await api('nodes')
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].id, initial.id)
  assert.equal(nodes[0].subscriptionId, null)
})

test('rejects crossing browser origins, DNS rebinding hosts, and reserved routing ports', async t => {
  const { api, base } = await setup(t)
  const rebinding = await new Promise((resolve, reject) => {
    request(base + '/api/v1/status', { headers: { Host: 'rebinding.example.com' } }, response => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject).end()
  })
  assert.equal(rebinding, 403)
  assert.equal((await api('routing', 'PATCH', {}, { Origin: 'https://other.example.com' }))[0], 403)
  for (const proxyPort of [10808, 10819, 3092, 3099]) assert.equal((await api('routing', 'PATCH', { proxyPort }))[0], 400)
  const [code, { routing }] = await api('routing', 'PATCH', { proxyPort: 10850, groups: ['openai'], domains: ['Example.com'] })
  assert.equal(code, 200)
  assert.equal(routing.proxyPort, 10850)
  assert.deepEqual(routing.domains, ['example.com'])
  assert.equal((await api('routing', 'PATCH', { mode: 'domains', domains: ['api.example.com.evil/..'] }))[0], 400)
})


test('uses per-target results and distinguishes routed probes from direct traffic', async t => {
  const { api } = await setup(t)
  const initial = (await api('status'))[1]
  assert.equal(initial.routing.mode, 'bypass-cn')
  assert.deepEqual(initial.probeTargets.map(target => target.id), ['cloudflare', 'github', 'openai'])
  assert.equal((await api('nodes/probe', 'POST', { target: 'https://example.com/' }))[0], 400)
  assert.equal((await api('proxy/test-active', 'POST', { target: '127.0.0.1' }))[0], 400)
  assert.equal((await api('routing', 'PATCH', { mode: 'unsupported' }))[0], 400)
  assert.equal((await api('routing', 'PATCH', { mode: 'direct' }))[0], 200)
  const [, check] = await api('proxy/test-active', 'POST', { target: 'cloudflare' })
  assert.equal(check.target, 'cloudflare')
  assert.equal(check.result.route, 'direct')
  assert.equal((await api('status'))[1].activeProbes.cloudflare.statusCode, 200)

  const fields = sample('演示线路', 'proxy.example.com')
  await api('nodes/import', 'POST', { mode: 'manual', fields })
  let node = (await api('nodes'))[1].nodes[0]
  await api('nodes/probe', 'POST', { ids: [node.id], target: 'github' })
  await api('nodes/probe', 'POST', { ids: [node.id] })
  node = (await api('nodes'))[1].nodes[0]
  assert.equal(node.probes.github.statusCode, 200)
  assert.equal(node.probe.statusCode, 401)
  await api('nodes/' + node.id + '/activate', 'POST', {})
  await api('routing', 'PATCH', { mode: 'bypass-cn' })
  const [, bypass] = await api('proxy/test-active', 'POST', { target: 'github' })
  assert.equal(bypass.result.route, 'routing-policy')
  assert.equal((await api('status'))[1].activeProbes.cloudflare, undefined)
  await api('routing', 'PATCH', { mode: 'all' })
  assert.equal((await api('proxy/test-active', 'POST', { target: 'github' }))[1].result.route, 'selected-node')
})

test('stores new modes with an older-version fallback and preserves prior routing on upgrade', async t => {
  const { directory } = await setup(t)
  const path = join(directory, 'state.json')
  const options = { managementPort: 3092 }
  const store = createStore(directory, options)
  const disk = async () => JSON.parse(await readFile(path, 'utf8'))
  assert.equal(store.initial.routing.mode, 'bypass-cn')
  assert.equal((await disk()).routing.mode, 'domains')
  store.save({ ...store.initial, routing: { ...store.initial.routing, mode: 'direct', groups: ['openai'] } })
  const stored = await disk()
  assert.equal(stored.routing.mode, 'domains')
  assert.deepEqual(stored.routing.groups, [])
  assert.equal(stored.routing.unmatched, 'direct')
  assert.deepEqual(createStore(directory, options).initial.routing.groups, ['openai'])

  stored.routing = { ...stored.routing, mode: 'all' }
  await writeFile(path, JSON.stringify(stored))
  assert.equal(createStore(directory, options).initial.routing.mode, 'all')
  delete stored.routingPreset
  stored.routing = { ...stored.routing, mode: 'domains', groups: ['openai'], unmatched: 'reject' }
  await writeFile(path, JSON.stringify(stored))
  assert.deepEqual(createStore(directory, options).initial.routing, stored.routing)
})
