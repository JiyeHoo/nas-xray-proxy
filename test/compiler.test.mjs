import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as httpServer, request } from 'node:http'
import { createServer, createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { compileProbeXray, compileXray, evaluateDomainRule, routesThroughNode } from '../src/xray/compiler.mjs'
import { loadGeoMatcher } from '../src/xray/geo.mjs'

const nodes = ['one', 'two'].map(id => ({ id, outbound: { protocol: 'shadowsocks', tag: 'regenerate' } }))
const routing = {
  mode: 'domains', proxyPort: 10820, socksEnabled: false, socksPort: 10821,
  groups: ['openai'], domains: ['EXAMPLE.org.', 'example.org'], unmatched: 'reject',
}
const state = { nodes, activeNodeId: 'two', routing }
const options = { probePort: 13241, probeSecret: 'random-probe-password', managementPort: 3092 }

test('binds all listeners to loopback and limits probe users to three target hosts on TCP 443', () => {
  const configuration = compileXray(state, options)
  assert.deepEqual(configuration.inbounds.map(({ port, listen }) => [port, listen]), [
    [10820, '127.0.0.1'], [13241, '127.0.0.1'],
  ])
  assert.deepEqual(configuration.inbounds[1].settings.accounts, nodes.map(({ id }) => ({
    user: 'node_' + id, pass: options.probeSecret,
  })))
  assert.deepEqual(configuration.outbounds.map(outbound => outbound.tag), ['reject', 'direct', 'node_one', 'node_two'])
  assert.deepEqual(configuration.routing.rules.slice(0, 2), ['node_one', 'node_two'].map(tag => ({
    type: 'field', inboundTag: ['probe-http'], user: [tag],
    domain: ['full:www.cloudflare.com', 'full:github.com', 'full:api.openai.com'],
    network: 'tcp', port: '443', outboundTag: tag,
  })))
  assert.equal(configuration.routing.rules[2].outboundTag, 'reject')
  const business = configuration.routing.rules[3]
  assert.equal(business.outboundTag, 'node_two')
  assert.equal(business.domain.filter(domain => domain === 'domain:example.org').length, 1)
})

test('single-use probes compile only the authenticated loopback listener and selected outbound', () => {
  const config = compileProbeXray([nodes[1]], options)
  assert.deepEqual(config.inbounds, [{ tag: 'probe-http', listen: '127.0.0.1', port: options.probePort, protocol: 'http',
    settings: { accounts: [{ user: 'node_two', pass: options.probeSecret }] } }])
  assert.deepEqual(config.outbounds.map(({ tag }) => tag), ['reject', 'node_two'])
  assert.deepEqual(config.routing.rules, [
    { type: 'field', inboundTag: ['probe-http'], user: ['node_two'],
      domain: ['full:www.cloudflare.com', 'full:github.com', 'full:api.openai.com'], network: 'tcp', port: '443', outboundTag: 'node_two' },
    { type: 'field', inboundTag: ['probe-http'], outboundTag: 'reject' },
  ])
  assert.equal(config.stats, undefined)
  assert.equal(config.api, undefined)
  assert.throws(() => compileProbeXray(nodes, { ...options, excludePorts: [options.probePort] }), /测速监听参数无效/)
})

test('sends both business listeners to the active node in all mode', () => {
  const configuration = compileXray({ ...state, routing: { ...routing, mode: 'all', socksEnabled: true } }, options)
  assert.equal(configuration.inbounds[1].protocol, 'socks')
  assert.deepEqual(configuration.routing.rules.at(-1), {
    type: 'field', inboundTag: ['proxy-http', 'proxy-socks'], outboundTag: 'node_two',
  })
})

test('bypass-cn checks domain rules first and uses the active node for all other traffic', () => {
  const policy = { ...routing, mode: 'bypass-cn', socksEnabled: true, unmatched: 'direct' }
  const configuration = compileXray({ ...state, routing: policy }, options)
  const business = { type: 'field', inboundTag: ['proxy-http', 'proxy-socks'] }
  assert.equal(configuration.routing.domainStrategy, 'IPOnDemand')
  assert.deepEqual(configuration.routing.rules.slice(-3), [
    { ...business, domain: ['geosite:cn'], outboundTag: 'direct' },
    { ...business, ip: ['geoip:private', 'geoip:cn'], outboundTag: 'direct' },
    { ...business, outboundTag: 'node_two' },
  ])
  assert.equal(compileXray({ ...state, routing: policy, activeNodeId: null }, options).routing.rules.at(-1).outboundTag, 'reject')
  assert.equal(routesThroughNode(policy, 'api.openai.com'), false)
})

test('direct mode sends both business listeners direct and preserves the authenticated probe routes', () => {
  const policy = { ...routing, mode: 'direct', socksEnabled: true }
  const configuration = compileXray({ ...state, routing: policy, activeNodeId: null }, options)
  assert.equal(configuration.routing.domainStrategy, 'AsIs')
  assert.equal(configuration.routing.rules[0].outboundTag, 'node_one')
  assert.deepEqual(configuration.routing.rules.at(-1), {
    type: 'field', inboundTag: ['proxy-http', 'proxy-socks'], outboundTag: 'direct',
  })
  assert.equal(routesThroughNode(policy, 'api.openai.com'), false)
})

test('AI routes run after private protection and before mainland and main policies', () => {
  const settings = { aiPolicyEnabled: true, aiNodeId: 'one', aiGroups: ['openai', 'gemini'] }
  for (const mode of ['bypass-cn', 'domains', 'all', 'direct']) {
    const policy = { ...routing, ...settings, mode }
    const configured = compileXray({ ...state, routing: policy }, options)
    const business = configured.routing.rules.filter(rule => rule.inboundTag.includes('proxy-http'))
    const dedicated = business.findIndex(rule => rule.outboundTag === 'node_one')
    assert.equal(dedicated, { 'bypass-cn': 1, domains: 0, all: -1, direct: -1 }[mode])
    if (dedicated !== -1) assert.ok(business[dedicated].domain.includes('domain:openai.com'))
    if (mode === 'bypass-cn') {
      assert.deepEqual(business[0].ip, ['geoip:private'])
      assert.deepEqual(business[dedicated + 1].domain, ['geosite:cn'])
    }
  }
  const same = compileXray({ ...state, routing: { ...routing, ...settings, aiNodeId: state.activeNodeId } }, options)
  const missing = compileXray({ ...state, routing: { ...routing, ...settings, aiNodeId: 'gone' } }, options)
  for (const config of [same, missing]) assert.equal(config.routing.rules.filter(rule => rule.inboundTag.includes('proxy-http')).length, 2)
})

test('domains keeps the AI allowlist on the main route when the two roles share a node', () => {
  const policy = { ...routing, groups: ['github'], domains: [], aiPolicyEnabled: true, aiNodeId: state.activeNodeId,
    aiGroups: ['openai'] }
  const current = { ...state, routing: policy }
  const configured = compileXray(current, options)
  const business = configured.routing.rules.filter(rule => rule.inboundTag.includes('proxy-http'))
  assert.equal(business.length, 2)
  assert.equal(business[0].outboundTag, 'node_two')
  assert.ok(business[0].domain.includes('domain:openai.com'))
  assert.ok(business[0].domain.includes('domain:github.com'))
  const matched = evaluateDomainRule(current, 'api.openai.com')
  assert.equal(matched.action, 'proxy')
  assert.equal(matched.nodeId, 'two')
  assert.match(matched.matchedRule, /AI 服务走主节点.*OpenAI/)
  assert.equal(evaluateDomainRule(current, 'api.anthropic.com').action, 'reject')
})

test('stats listener is internal and first routed to only the StatsService', () => {
  const statsPort = 13242
  const config = compileXray(state, { ...options, statsPort })
  assert.deepEqual(config.api, { tag: 'api', services: ['StatsService'] })
  assert.deepEqual(config.stats, {})
  assert.equal(config.policy.system.statsInboundUplink, true)
  assert.equal(config.policy.system.statsInboundDownlink, true)
  assert.deepEqual(config.inbounds.find(inbound => inbound.port === statsPort), {
    protocol: 'dokodemo-door', listen: '127.0.0.1', port: statsPort, tag: 'api-in', settings: { address: '127.0.0.1' },
  })
  assert.deepEqual(config.routing.rules[0], { type: 'field', inboundTag: ['api-in'], outboundTag: 'api' })
  assert.throws(() => compileXray(state, { ...options, statsPort: options.probePort }), /统计监听/)
  assert.throws(() => compileXray(state, { ...options, statsPort: 10808 }), /统计监听/)
})

test('rule evaluation accepts hosts, IPs and HTTP URLs and matches the compiled priority', () => {
  const dedicated = { ...state, routing: { ...routing, mode: 'bypass-cn',
    aiPolicyEnabled: true, aiNodeId: 'one', aiGroups: ['openai'] } }
  const geo = { isPrivate: ip => ip.startsWith('192.168.'), isChinaIp: ip => ip === '223.5.5.5',
    isChinaDomain: host => host === 'www.baidu.com' }
  const toAi = evaluateDomainRule(dedicated, 'https://Api.OpenAI.com/v1/models', { geo, addresses: ['1.1.1.1'] })
  assert.equal(toAi.action, 'ai-proxy')
  assert.equal(toAi.nodeId, 'one')
  assert.equal(toAi.host, 'api.openai.com')
  assert.match(toAi.matchedRule, /OpenAI/)
  assert.equal(evaluateDomainRule(dedicated, 'api.openai.com', { geo, addresses: ['192.168.1.1'] }).action, 'direct')
  assert.equal(evaluateDomainRule(dedicated, 'github.com', { geo }).action, 'proxy')
  assert.match(evaluateDomainRule(dedicated, 'github.com', { geo }).note, /DNS/)
  assert.match(evaluateDomainRule(dedicated, '192.168.1.1', { geo }).matchedRule, /private/)
  assert.match(evaluateDomainRule(dedicated, '223.5.5.5', { geo }).matchedRule, /geoip:cn/)
  assert.match(evaluateDomainRule(dedicated, 'www.baidu.com', { geo }).matchedRule, /geosite:cn/)
  assert.equal(evaluateDomainRule({ ...state, routing: { ...routing, mode: 'direct' } }, 'github.com').action, 'direct')
  assert.equal(evaluateDomainRule({ ...state, routing: { ...routing, mode: 'all' } }, 'github.com').action, 'proxy')
  assert.equal(evaluateDomainRule({ ...state, activeNodeId: null }, 'api.openai.com').action, 'reject')
  for (const input of ['*.example.com', 'https://user:password@example.com/a', 'file:///tmp/config', 'a b']) {
    assert.throws(() => evaluateDomainRule(state, input), { status: 400 })
  }
})

test('fails closed by default, and direct for unmatched is explicit', () => {
  const empty = { ...state, activeNodeId: null, nodes: [] }
  const failClosed = compileXray(empty)
  assert.equal(failClosed.inbounds.length, 1)
  assert.equal(failClosed.outbounds[0].protocol, 'blackhole')
  assert.equal(failClosed.routing.rules.at(-1).outboundTag, 'reject')
  const direct = compileXray({ ...empty, routing: { ...routing, unmatched: 'direct' } })
  assert.equal(direct.routing.rules[0].outboundTag, 'reject')
  assert.equal(direct.routing.rules[1].outboundTag, 'direct')
})

test('rejects reserved ports, invalid domain patterns, and missing selections', () => {
  for (const proxyPort of [10808, 10819, 3099, 3092, 10821, 80, 65536]) {
    assert.throws(() => compileXray({ ...state, routing: { ...routing, proxyPort } }, options), /端口/)
  }
  assert.throws(() => compileXray({ ...state, activeNodeId: 'missing' }, options), /当前节点/)
  assert.throws(() => compileXray({ ...state, routing: { ...routing, domains: ['regexp:.*'] } }, options), /域名/)
  assert.throws(() => compileXray({ ...state, routing: { ...routing, groups: ['constructor'] } }, options), /域名组/)
})

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

async function unusedPort() {
  const server = createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}

function readThrough(port, username, target = 'api.openai.com:443') {
  return new Promise((resolve, reject) => {
    const headers = { Host: target }
    if (username) headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(username + ':' + options.probeSecret).toString('base64')
    const query = request({ host: '127.0.0.1', port, method: 'CONNECT', path: target, headers, agent: false,
      signal: AbortSignal.timeout(2500) })
    query.on('error', reject)
    query.on('connect', (response, socket, head) => {
      socket.on('error', reject)
      if (response.statusCode !== 200) {
        socket.destroy()
        resolve([response.statusCode, ''])
        return
      }
      const chunks = [head]
      socket.on('data', chunk => chunks.push(chunk))
      socket.on('end', () => resolve([response.statusCode, Buffer.concat(chunks).toString().split('\r\n\r\n').at(-1)]))
      socket.setTimeout(2500, () => {
        socket.destroy()
        reject(new Error('test backend timed out'))
      })
      socket.write('GET /v1/models HTTP/1.1\r\nHost: ' + target + '\r\nConnection: close\r\n\r\n')
    })
    query.end()
  })
}

function live(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.on('connect', () => { socket.destroy(); resolve(true) })
    socket.on('error', () => resolve(false))
  })
}

async function realProxy(t, config, port, env = process.env) {
  const directory = await mkdtemp(join(tmpdir(), 'nas-xray-compiler-'))
  const path = join(directory, 'xray.json')
  await writeFile(path, JSON.stringify(config), { mode: 0o600 })
  const child = spawn(process.env.XRAY_TEST_BINARY, ['run', '-c', path], { stdio: 'ignore', env })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await once(child, 'exit')
    }
    await rm(directory, { force: true, recursive: true })
  })
  for (let retry = 0; retry < 60; retry++) {
    if (await live(port)) return
    if (child.exitCode !== null) break
    await delay(25)
  }
  assert.fail('official Xray did not start')
}

test('upstream Xray dispatches authenticated HTTP probe connections per user independently of business', {
  skip: !process.env.XRAY_TEST_BINARY,
}, async t => {
  const routes = ['first backend', 'second backend'].map(text => httpServer((_, response) => response.end(text)))
  const backends = await Promise.all(routes.map(listen))
  for (const server of routes) t.after(() => new Promise(resolve => server.close(resolve)))
  const proxyPort = await unusedPort()
  const probePort = await unusedPort()
  const config = compileXray({ ...state, routing: { ...routing, proxyPort } }, { ...options, probePort })
  for (const [index, { id }] of nodes.entries()) {
    const slot = config.outbounds.findIndex(outbound => outbound.tag === 'node_' + id)
    config.outbounds[slot] = {
      tag: 'node_' + id, protocol: 'freedom', settings: { redirect: '127.0.0.1:' + backends[index] },
    }
  }
  await realProxy(t, config, probePort)
  assert.equal((await readThrough(probePort))[0], 407)
  const rejected = readThrough(probePort, 'node_one', 'other.example:443').catch(error => {
    if (error.code === 'ECONNRESET' || error.code === 'EPIPE') return [200, '']
    throw error
  })
  assert.deepEqual(await Promise.all([
    readThrough(probePort, 'node_one', 'www.cloudflare.com:443'), readThrough(probePort, 'node_two', 'github.com:443'),
    readThrough(probePort, 'node_one'), rejected, readThrough(proxyPort),
  ]), [[200, 'first backend'], [200, 'second backend'], [200, 'first backend'], [200, ''], [200, 'second backend']])
})

const geoAssets = process.env.XRAY_TEST_BINARY && dirname(process.env.XRAY_TEST_BINARY)
test('official Geo assets route China domains, IPs and private LAN direct', {
  skip: !geoAssets || ['geoip.dat', 'geosite.dat'].some(asset => !existsSync(join(geoAssets, asset))),
}, async t => {
  const routes = ['direct backend', 'node backend'].map(text => httpServer((_, response) => response.end(text)))
  const backends = await Promise.all(routes.map(listen))
  for (const server of routes) t.after(() => new Promise(resolve => server.close(resolve)))
  const proxyPort = await unusedPort()
  const probePort = await unusedPort()
  const domains = { ...routing, mode: 'bypass-cn', proxyPort }
  const config = compileXray({ ...state, nodes: [nodes[1]], routing: domains }, { ...options, probePort })
  config.dns = { hosts: { 'full:github.com': '140.82.112.4' }, servers: ['localhost'] }
  for (const [index, tag] of ['direct', 'node_two'].entries()) {
    const slot = config.outbounds.findIndex(outbound => outbound.tag === tag)
    config.outbounds[slot] = { tag, protocol: 'freedom', settings: { redirect: '127.0.0.1:' + backends[index] } }
  }
  await realProxy(t, config, proxyPort, { ...process.env, XRAY_LOCATION_ASSET: geoAssets })
  const targets = ['www.baidu.com', '223.5.5.5', '192.168.1.7', 'github.com']
  const results = await Promise.all(targets.map(target => readThrough(proxyPort, undefined, target + ':443')))
  assert.deepEqual(results.map(result => result[1]), ['direct backend', 'direct backend', 'direct backend', 'node backend'])
  const geo = await loadGeoMatcher(geoAssets)
  assert.deepEqual(targets.map(target => evaluateDomainRule({ ...state, routing: domains }, target, { geo }).action),
    ['direct', 'direct', 'direct', 'proxy'])
})
