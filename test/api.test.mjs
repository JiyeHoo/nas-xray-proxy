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

async function setup(t, { beforeStop = () => {}, beforeIsolatedProbe = () => {}, measureLatency } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'proxy-api-'))
  const disk = createStore(directory, { managementPort: 3092 })
  let shouldFailSave = false
  const store = {
    initial: disk.initial,
    save(state) {
      if (shouldFailSave) throw new Error(pass)
      disk.save(state)
    },
  }
  let candidateCount = 0
  let restartCount = 0
  let stopCount = 0
  let running = true
  const startedStates = []
  const isolatedProbeBatches = []
  const isolatedProbeEndpoint = { host: '127.0.0.1', port: 32124, secret: 'isolated-synthetic-credential' }
  let shouldFail = false
  let probeGeneration = 0
  let clock = Date.now()
  let remote = parseManual(sample('测试订阅节点', 'proxy1.example.com'))
  let probeResult = (node, target) => ({ nodeId: node.id, status: 'ok', statusCode: target === 'openai' ? 401 : 200, latencyMs: 20 })
  const manager = {
    status: () => ({ running, version: '26.11.9' }),
    probeEndpoint: () => running ? { host: '127.0.0.1', port: 32123, secret: pass + probeGeneration } : null,
    async withProbeEndpoint(nodes, probe) {
      assert.equal(running, false)
      isolatedProbeBatches.push(nodes.map(node => node.id))
      await beforeIsolatedProbe()
      return probe(isolatedProbeEndpoint)
    },
    async start(candidate) {
      startedStates.push(candidate)
      if (shouldFail) throw Object.assign(new Error(pass), { status: 502, code: 'XRAY_START_FAILED' })
      running = true
    },
    async stop() {
      stopCount++
      await beforeStop()
      running = false
    },
    async validate() {},
    async restart() { restartCount++ },
    async apply(candidate, previous, persist) {
      candidateCount++
      if (shouldFail) throw Object.assign(new Error(pass), { status: 502, code: 'XRAY_START_FAILED' })
      persist(candidate)
    },
  }
  const service = createService({ store, manager, managementPort: 3092, now: () => clock,
    measureLatency,
    loadSubscription: async () => remote,
    probeCandidates: async (nodes, endpoint, { target }) => {
      if (!running) assert.deepEqual(endpoint, isolatedProbeEndpoint)
      return nodes.map(node => probeResult(node, target))
    },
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
    await service.close()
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
  return { api, base, directory, service, advance: ms => { clock += ms }, setRemote: value => { remote = value },
    setProbeResult: fn => { probeResult = fn }, reloadProbes: () => { probeGeneration++ },
    fail: value => { shouldFail = value }, failSave: value => { shouldFailSave = value },
    applies: () => candidateCount, restarts: () => restartCount,
    stops: () => stopCount, startedStates, isolatedProbeBatches }
}

test('mount, health, imports, edits, real-exit test, activation, rollback and restart', async t => {
  const { api, base, directory, fail, applies, restarts } = await setup(t)
  const root = base + '/openclaw/apps/xray-proxy/'
  const page = await fetch(root)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'; style-src 'self'.*frame-ancestors 'none'/)
  const html = await page.text()
  assert.doesNotMatch(html, /(?:href|src)="\/(?!\/)|\s(?:style|on\w+)=|<style\b|<script\b(?![^>]*\bsrc=)/i)
  for (const asset of ['styles/app.css', 'js/main.js', 'js/api.js', 'js/charts.js', 'js/views.js']) {
    assert.equal((await fetch(root + asset)).status, 200)
  }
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
  assert.deepEqual(createStore(directory, options).initial.routing,
    { ...stored.routing, aiPolicyEnabled: false, aiNodeId: null, aiGroups: ['openai', 'anthropic', 'gemini'] })
})

test('fast mode switching, AI policy and route diagnostics share the current state', async t => {
  const { api, setProbeResult } = await setup(t)
  assert.equal((await api('routing/mode', 'POST', { mode: 'all' }))[0], 409)
  assert.equal((await api('routing/mode', 'POST', { mode: 'direct' }))[1].routing.mode, 'direct')
  for (const name of ['慢速线路', '快速线路', 'AI 线路']) {
    await api('nodes/import', 'POST', { mode: 'manual', fields: sample(name, 'proxy.example.com') })
  }
  const [, { nodes: [slow, fast, ai] }] = await api('nodes')
  setProbeResult(node => ({ nodeId: node.id, status: 'ok', statusCode: 200,
    latencyMs: node.id === fast.id ? 40 : 80, region: 'JP', exitIpMasked: '104.28.*.*' }))
  assert.equal((await api('routing/mode', 'POST', { mode: 'all' }))[1].activeNodeId, fast.id)
  assert.equal((await api('nodes/activate-fastest', 'POST', {}))[1].activeNodeId, fast.id)
  assert.equal((await api('routing', 'PATCH', { aiPolicyEnabled: true }))[0], 400)
  assert.equal((await api('routing', 'PATCH', { mode: 'domains', groups: ['github'],
    aiPolicyEnabled: true, aiNodeId: ai.id, aiGroups: ['openai'] }))[0], 200)
  assert.equal((await api('status'))[1].aiNode.name, ai.name)
  const [, aiRoute] = await api('routing/test', 'POST', { host: 'https://api.openai.com/v1/models?demo=private' })
  assert.equal(aiRoute.nodeId, ai.id)
  assert.equal(aiRoute.action, 'ai')
  assert.equal(aiRoute.host, 'api.openai.com')
  assert.doesNotMatch(JSON.stringify(aiRoute), /private|v1\/models/)
  assert.equal((await api('routing/test', 'POST', { host: 'github.com' }))[1].nodeId, fast.id)
  assert.equal((await api('routing/test', 'POST', { host: 'file:///etc/passwd' }))[0], 400)
  assert.equal((await api('proxy/test-active', 'POST', { target: 'openai' }))[1].result.route, 'ai-node')
  assert.equal((await api('nodes/' + ai.id, 'DELETE'))[0], 200)
  assert.equal((await api('status'))[1].routing.aiNodeId, null)
  assert.equal((await api('status'))[1].activeNodeId, fast.id)
  assert.equal((await api('nodes'))[1].nodes.find(node => node.id === slow.id).region, 'JP')
  assert.equal((await api('traffic'))[1].supported, false)
})

test('automatic failover selects the quickest healthy backup, with an auditable rollback', async t => {
  const { api, service, setProbeResult } = await setup(t)
  for (const name of ['主节点', '健康慢线', '健康快线']) {
    await api('nodes/import', 'POST', { mode: 'manual', fields: sample(name, 'proxy.example.com') })
  }
  const [, { nodes: [main, slow, fast] }] = await api('nodes')
  await api('nodes/' + main.id + '/activate', 'POST', {})
  const measured = []
  setProbeResult((node, target) => {
    measured.push([node.id, target])
    return { nodeId: node.id, status: node.id === main.id ? 'error' : 'ok', latencyMs: node.id === fast.id ? 45 : 160 }
  })
  assert.equal((await api('guard'))[1].enabled, false)
  assert.equal((await api('guard', 'PATCH', { intervalSec: 5 }))[0], 400)
  await api('guard', 'PATCH', { enabled: true, failureThreshold: 2, target: 'github' })
  await service.checkGuard()
  assert.equal((await api('guard'))[1].consecutiveFailures, 1)
  await service.checkGuard()
  const [, status] = await api('status')
  assert.equal(status.activeNodeId, fast.id)
  assert.equal(status.previousNodeId, main.id)
  assert.equal(status.guard.switchCount, 1)
  assert.match(status.guard.lastSwitchReason, /45 ms/)
  assert.deepEqual(measured, [main, main, slow, fast].map(({ id }) => [id, 'github']))
  assert.match((await api('logs'))[1].lines.join('\n'), /自动故障转移.*已切换/)
  await service.checkGuard()
  assert.match((await api('guard'))[1].lastSwitchReason, /45 ms/)
  assert.equal((await api('nodes/rollback', 'POST', {}))[1].activeNodeId, main.id)
  await api('routing/mode', 'POST', { mode: 'direct' })
  const before = measured.length
  await service.checkGuard()
  assert.equal(measured.length, before)
})

test('prune protects both exits and only removes recent failures for the chosen target', async t => {
  const { api, advance, setProbeResult } = await setup(t)
  for (const name of ['当前主口', '当前 AI 口', '受限', '旧记录', '未测试']) {
    await api('nodes/import', 'POST', { mode: 'manual', fields: sample(name, 'proxy.example.com') })
  }
  const [, { nodes: [main, ai, blocked, stale, untested] }] = await api('nodes')
  await api('nodes/' + main.id + '/activate', 'POST', {})
  await api('routing', 'PATCH', { aiPolicyEnabled: true, aiNodeId: ai.id })
  setProbeResult(node => ({ nodeId: node.id, status: node.id === blocked.id ? 'blocked' : 'error', latencyMs: 160 }))
  await api('nodes/probe', 'POST', { ids: [stale.id], target: 'github' })
  advance(16 * 60_000)
  await api('nodes/probe', 'POST', { ids: [main.id, ai.id, blocked.id], target: 'github' })
  assert.equal((await api('nodes/prune-dead', 'POST', { target: 'cloudflare' }))[1].removedCount, 0)
  const [, deleted] = await api('nodes/prune-dead', 'POST', { target: 'github' })
  assert.deepEqual(deleted, { removed: 1, removedCount: 1, protectedIds: [main.id, ai.id] })
  assert.deepEqual((await api('nodes'))[1].nodes.map(node => node.id), [main.id, ai.id, stale.id, untested.id])
})

test('probe results from a replaced kernel cannot mark healthy backups for deletion', async t => {
  const { api, reloadProbes, setProbeResult } = await setup(t)
  await api('nodes/import', 'POST', { mode: 'manual', fields: sample('备用节点', 'proxy.example.com') })
  setProbeResult(node => {
    reloadProbes()
    return { nodeId: node.id, status: 'error', latencyMs: 20 }
  })
  assert.equal((await api('nodes/probe', 'POST', { target: 'cloudflare' }))[0], 409)
  assert.equal((await api('nodes/prune-dead', 'POST', { target: 'cloudflare' }))[1].removedCount, 0)
  assert.equal((await api('nodes'))[1].nodes.length, 1)
})

test('subscriptions publish quota and scheduling metadata and keep explicitly retained nodes', async t => {
  const { api, setRemote } = await setup(t)
  const userinfo = { upload: 1, download: 3, total: 8, expire: 2_000_000_000 }
  setRemote({ ...parseManual(sample('示例订阅节点', 'proxy.example.com')), userinfo })
  const [, { id }] = await api('subscriptions', 'POST', { name: '演示订阅', url: subscription })
  assert.equal((await api('subscriptions/' + id, 'PATCH', { autoRefreshHours: 30 }))[0], 400)
  const [, { subscription: result }] = await api('subscriptions/' + id, 'PATCH', { name: '新名称', autoRefreshHours: 168 })
  assert.deepEqual(result.userinfo, userinfo)
  assert.equal(result.autoRefreshHours, 168)
  assert.equal(result.lastRefreshedAt, result.updatedAt)
  assert.equal(result.name, '新名称')
  assert.doesNotMatch(JSON.stringify(result), /synthetic-subscription-secret|example\.com/)
  assert.equal((await api('subscriptions/' + id, 'DELETE', { removeNodes: false }))[0], 200)
  assert.equal((await api('nodes'))[1].nodes[0].subscriptionId, null)
})

test('disabling the proxy preserves configuration and queues edits without starting Xray', { timeout: 8_000 }, async t => {
  const stopEntered = Promise.withResolvers()
  const allowStop = Promise.withResolvers()
  const { api, base, directory, service, applies, stops, restarts, startedStates, setProbeResult } = await setup(t, {
    beforeStop: () => { stopEntered.resolve(); return allowStop.promise },
  })
  t.after(allowStop.resolve)
  assert.equal((await api('status'))[1].proxyEnabled, true)
  assert.equal((await api('proxy', 'PATCH', { enabled: 'false' }))[0], 400)
  for (const name of ['旧主节点', '现主节点', 'AI 节点']) {
    assert.equal((await api('nodes/import', 'POST', { mode: 'manual', fields: sample(name, 'unused.example.com') }))[0], 200)
  }
  const [, { nodes: [previous, active, ai] }] = await api('nodes')
  await api('nodes/' + previous.id + '/activate', 'POST', {})
  await api('nodes/' + active.id + '/activate', 'POST', {})
  assert.equal((await api('routing', 'PATCH', {
    mode: 'domains', groups: ['github'], aiPolicyEnabled: true, aiNodeId: ai.id, aiGroups: ['openai'],
  }))[0], 200)
  await api('guard', 'PATCH', { enabled: true })
  const before = applies()

  const disabling = api('proxy', 'PATCH', { enabled: false })
  await Promise.race([
    stopEntered.promise,
    disabling.then(([code]) => { if (!stops()) assert.fail('disable did not reach Xray stop, HTTP ' + code) }),
  ])
  let changed
  try {
    changed = service.updateRouting({ domains: ['edited.example.com'] })
  } finally {
    allowStop.resolve()
  }
  const [code, disabled] = await disabling
  assert.equal(code, 200)
  assert.equal(disabled.proxyEnabled, false)
  assert.equal(disabled.running, false)
  assert.equal(disabled.routing.mode, 'domains')
  assert.equal(disabled.activeNodeId, active.id)
  assert.equal(disabled.previousNodeId, previous.id)
  assert.equal(disabled.routing.aiNodeId, ai.id)
  assert.deepEqual((await changed).routing.domains, ['edited.example.com'])
  const health = await fetch(base + '/healthz')
  assert.equal(health.status, 200)
  assert.equal((await health.json()).xrayRunning, false)
  assert.equal((await fetch(base + '/openclaw/apps/xray-proxy/')).status, 200)

  let probeCalls = 0
  setProbeResult(() => { probeCalls++ })
  await service.checkGuard()
  assert.equal(probeCalls, 0)
  for (const path of ['proxy/test-active', 'xray/restart']) {
    const [status, data] = await api(path, 'POST', {})
    assert.equal(status, 409)
    assert.equal(data.error.code, 'PROXY_DISABLED')
  }
  assert.equal((await api('nodes/' + ai.id, 'PATCH', { fields: { name: '已编辑 AI 节点' } }))[0], 200)
  assert.equal((await api('nodes/rollback', 'POST', {}))[1].activeNodeId, previous.id)
  assert.equal(applies(), before)
  assert.equal(restarts(), 0)
  assert.equal(startedStates.length, 0)
  const saved = createStore(directory, { managementPort: 3092 }).initial
  assert.equal(saved.proxyEnabled, false)
  assert.equal(saved.activeNodeId, previous.id)
  assert.deepEqual(saved.routing.domains, ['edited.example.com'])
  assert.equal(saved.routing.aiNodeId, ai.id)

  const [enableCode, enabled] = await api('proxy', 'PATCH', { enabled: true })
  assert.equal(enableCode, 200)
  assert.equal(enabled.proxyEnabled, true)
  assert.equal(enabled.running, true)
  assert.equal(enabled.activeNodeId, previous.id)
  assert.deepEqual(startedStates[0].routing.domains, ['edited.example.com'])
  assert.equal(startedStates[0].nodes.find(node => node.id === ai.id).name, '已编辑 AI 节点')
})

test('disabled business proxy supports isolated node probes and choosing a measured winner', { timeout: 8_000 }, async t => {
  const isolatedEntered = Promise.withResolvers()
  const allowIsolated = Promise.withResolvers()
  const { api, directory, applies, startedStates, isolatedProbeBatches, setProbeResult } = await setup(t, {
    beforeIsolatedProbe: () => { isolatedEntered.resolve(); return allowIsolated.promise },
  })
  t.after(allowIsolated.resolve)
  for (const name of ['常规节点', '测速最快节点']) {
    assert.equal((await api('nodes/import', 'POST', { mode: 'manual', fields: sample(name, 'unused.example.com') }))[0], 200)
  }
  const [, { nodes: [first, fastest] }] = await api('nodes')
  const before = applies()
  assert.equal((await api('proxy', 'PATCH', { enabled: false }))[0], 200)
  assert.equal((await api('nodes/probe', 'POST', { target: 'https://127.0.0.1' }))[0], 400)
  assert.equal(isolatedProbeBatches.length, 0)
  const [entryCode, entryError] = await api('proxy/test-active', 'POST', { target: 'github' })
  assert.equal(entryCode, 409)
  assert.equal(entryError.error.code, 'PROXY_DISABLED')
  setProbeResult((node, target) => ({ nodeId: node.id, status: 'ok',
    statusCode: target === 'openai' ? 401 : 200, latencyMs: node.id === fastest.id ? 30 : 60 }))

  const single = api('nodes/probe', 'POST', { target: 'github', ids: [first.id] })
  await Promise.race([
    isolatedEntered.promise,
    single.then(([code]) => { if (!isolatedProbeBatches.length) assert.fail('isolated probe not entered, HTTP ' + code) }),
  ])
  try {
    const [code, response] = await api('nodes/probe', 'POST', { target: 'github' })
    assert.equal(code, 409)
    assert.equal(response.error.code, 'CONFLICT')
    assert.equal(isolatedProbeBatches.length, 1)
  } finally {
    allowIsolated.resolve()
  }
  const [singleCode, singleResult] = await single
  assert.equal(singleCode, 200)
  assert.equal(singleResult.target, 'github')
  assert.deepEqual(singleResult.results.map(result => [result.nodeId, result.statusCode]), [[first.id, 200]])
  assert.doesNotMatch(JSON.stringify(singleResult), /isolated-synthetic-credential/)

  const [allCode, allResults] = await api('nodes/probe', 'POST', {})
  assert.equal(allCode, 200)
  assert.equal(allResults.target, 'openai')
  assert.deepEqual(allResults.results.map(result => [result.nodeId, result.statusCode]), [[first.id, 401], [fastest.id, 401]])
  assert.deepEqual(isolatedProbeBatches, [[first.id], [first.id, fastest.id]])
  const [, { nodes }] = await api('nodes')
  assert.equal(nodes[0].probes.github.statusCode, 200)
  assert.equal(nodes[0].probe.statusCode, 401)
  assert.equal(nodes[1].probes.github, undefined)
  assert.equal(nodes[1].probe.statusCode, 401)

  const [pickCode, picked] = await api('nodes/activate-fastest', 'POST', { target: 'openai', probeFirst: true })
  assert.equal(pickCode, 200)
  assert.equal(picked.activeNodeId, fastest.id)
  assert.equal(picked.proxyEnabled, false)
  assert.equal(picked.running, false)
  assert.equal(isolatedProbeBatches.length, 2)
  assert.equal(applies(), before)
  assert.deepEqual(startedStates, [])
  const saved = createStore(directory, { managementPort: 3092 }).initial
  assert.equal(saved.proxyEnabled, false)
  assert.equal(saved.activeNodeId, fastest.id)
})

test('direct TCP latency is available with the business proxy off and ranks independently of website probes', async t => {
  const measured = []
  const { api, directory, applies, startedStates, isolatedProbeBatches, setProbeResult } = await setup(t, {
    measureLatency: async nodes => {
      measured.push(nodes.map(node => node.id))
      return nodes.map(node => ({ nodeId: node.id, status: 'ok', latencyMs: node.name === 'TCP 更快' ? 12 : 85 }))
    },
  })
  for (const name of ['站点更快', 'TCP 更快']) {
    assert.equal((await api('nodes/import', 'POST', { mode: 'manual', fields: sample(name, 'unused.example.com') }))[0], 200)
  }
  const [, { nodes: [siteFast, tcpFast] }] = await api('nodes')
  const before = applies()
  assert.equal((await api('proxy', 'PATCH', { enabled: false }))[0], 200)
  for (const body of [
    { ids: ['invalid-node-id'] },
    { ids: 'invalid-node-id' },
    { address: '127.0.0.1', port: 443 },
    { ids: [siteFast.id], target: 'github' },
  ]) assert.equal((await api('nodes/latency', 'POST', body))[0], 400)
  assert.equal(measured.length, 0)

  const [singleCode, initial] = await api('nodes/latency', 'POST', { ids: [siteFast.id, siteFast.id] })
  assert.equal(singleCode, 200)
  assert.deepEqual(initial.results.map(({ nodeId, status, latencyMs }) => [nodeId, status, latencyMs]), [[siteFast.id, 'ok', 85]])
  const [allCode, all] = await api('nodes/latency', 'POST', {})
  assert.equal(allCode, 200)
  assert.deepEqual(all.results.map(({ nodeId, latencyMs }) => [nodeId, latencyMs]), [[siteFast.id, 85], [tcpFast.id, 12]])
  assert.deepEqual(measured, [[siteFast.id], [siteFast.id, tcpFast.id]])
  assert.deepEqual(isolatedProbeBatches, [])
  assert.deepEqual(startedStates, [])

  const listedNodes = async () => (await api('nodes'))[1].nodes
  let nodes = await listedNodes()
  assert.equal(nodes[0].latency.latencyMs, 85)
  assert.equal(nodes[1].latency.latencyMs, 12)
  assert.deepEqual(nodes.map(node => node.probes), [{}, {}])
  setProbeResult(node => ({ nodeId: node.id, status: 'ok', statusCode: 200, latencyMs: node.id === siteFast.id ? 36 : 160 }))
  assert.equal((await api('nodes/probe', 'POST', { target: 'github' }))[0], 200)
  nodes = await listedNodes()
  assert.equal(nodes[0].probes.github.latencyMs, 36)
  assert.equal(nodes[1].probes.github.latencyMs, 160)
  assert.equal(nodes[0].latency.latencyMs, 85)
  assert.equal(nodes[1].latency.latencyMs, 12)

  const choose = async body => {
    const [code, selected] = await api('nodes/activate-fastest', 'POST', { probeFirst: true, ...body })
    assert.equal(code, 200)
    assert.equal(selected.proxyEnabled, false)
    assert.equal(selected.running, false)
    return selected.activeNodeId
  }
  assert.equal(await choose({ method: 'latency' }), tcpFast.id)
  assert.equal(await choose({ method: 'site', target: 'github' }), siteFast.id)
  assert.equal(await choose({ target: 'github' }), siteFast.id)
  assert.equal((await api('nodes/activate-fastest', 'POST', { method: 'invalid' }))[0], 400)
  assert.equal(applies(), before)
  assert.deepEqual(startedStates, [])
  assert.equal(isolatedProbeBatches.length, 1)
  assert.equal(createStore(directory, { managementPort: 3092 }).initial.proxyEnabled, false)

  assert.equal((await api('nodes/' + tcpFast.id, 'PATCH', { fields: { name: '新名称' } }))[0], 200)
  assert.equal((await api('nodes'))[1].nodes.find(node => node.id === tcpFast.id).latency.latencyMs, 12)
  assert.equal((await api('nodes/' + tcpFast.id, 'PATCH', { fields: { port: 8443 } }))[0], 200)
  nodes = await listedNodes()
  assert.equal(nodes[1].latency, null)
  assert.equal(nodes[1].probes.github, undefined)
  assert.equal(nodes[0].latency.latencyMs, 85)
})

test('latency fastest runs one direct measurement when no eligible cache exists', async t => {
  let measured = 0
  const { api, applies, isolatedProbeBatches, startedStates } = await setup(t, {
    async measureLatency(nodes) {
      measured++
      return nodes.map(node => node.name === '可达线路'
        ? { nodeId: node.id, status: 'ok', latencyMs: 42 }
        : { nodeId: node.id, status: 'error', reason: 'fixture-private-network-message', latencyMs: 1 })
    },
  })
  for (const name of ['不可达线路', '可达线路']) {
    await api('nodes/import', 'POST', { mode: 'manual', fields: sample(name, 'unused.example.com') })
  }
  const [, { nodes: [unreachable, reachable] }] = await api('nodes')
  const before = applies()
  await api('proxy', 'PATCH', { enabled: false })
  const [code, status] = await api('nodes/activate-fastest', 'POST', { method: 'latency', probeFirst: true })
  assert.equal(code, 200)
  assert.equal(status.activeNodeId, reachable.id)
  assert.equal(status.proxyEnabled, false)
  assert.equal(measured, 1)
  assert.deepEqual(startedStates, [])
  assert.deepEqual(isolatedProbeBatches, [])
  assert.equal(applies(), before)
  const failed = (await api('nodes'))[1].nodes.find(node => node.id === unreachable.id).latency
  assert.equal(failed.status, 'error')
  assert.doesNotMatch(JSON.stringify(failed), /fixture-private-network-message/)
})

test('failed enabling keeps the proxy disabled and keeps diagnostics private', async t => {
  const { api, directory, fail } = await setup(t)
  assert.equal((await api('proxy', 'PATCH', { enabled: false }))[0], 200)
  fail(true)
  const [status, failure] = await api('proxy', 'PATCH', { enabled: true })
  assert.equal(status, 502)
  assert.doesNotMatch(JSON.stringify(failure), /synthetic-password/)
  const [, current] = await api('status')
  assert.equal(current.proxyEnabled, false)
  assert.equal(current.running, false)
  assert.equal(createStore(directory, { managementPort: 3092 }).initial.proxyEnabled, false)
})

test('a failed toggle state write recovers the former running state in either direction', async t => {
  const { api, directory, failSave } = await setup(t)
  for (const current of [true, false]) {
    failSave(true)
    const [code, failure] = await api('proxy', 'PATCH', { enabled: !current })
    assert.equal(code, 502)
    assert.equal(failure.error.code, 'PROXY_STATE_NOT_SAVED')
    assert.doesNotMatch(JSON.stringify(failure), /synthetic-password/)
    const [, status] = await api('status')
    assert.equal(status.proxyEnabled, current)
    assert.equal(status.running, current)
    assert.equal(createStore(directory, { managementPort: 3092 }).initial.proxyEnabled, current)
    failSave(false)
    assert.equal((await api('proxy', 'PATCH', { enabled: !current }))[0], 200)
  }
})
