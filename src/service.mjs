import { randomUUID } from 'node:crypto'
import { AppError, invalid, missing, conflict } from './errors.mjs'
import { defaultGuard, isId, isObject, maxNodes, maxSubscriptions, validateGuard, validateRouting } from './store.mjs'
import { publicAddress, publicName } from './redact.mjs'
import { parseUriList, parseXrayJson, parseManual, fetchSubscription, validateSubscriptionUrl, outboundToFields } from './parsers/index.mjs'
import { probeNodes, probeActive } from './xray/prober.mjs'
import { measureNodeLatency } from './xray/node-latency.mjs'
import { evaluateDomainRule } from './xray/compiler.mjs'
import { createGuardScheduler, subscriptionNeedsRefresh } from './xray/guard.mjs'
import { probeTargets, resolveProbeTarget } from './xray/probe-targets.mjs'

const inputFields = new Set(['name', 'protocol', 'address', 'port', 'password', 'uuid', 'method', 'flow', 'security',
  'transport', 'sni', 'fingerprint', 'publicKey', 'shortId', 'path', 'host', 'serviceName', 'alterId', 'cipher'])
const editFields = new Set(['address', 'password', 'uuid', 'publicKey', 'shortId'])
const modes = {
  auto: body => /^[\s\uFEFF]*[{\[]/.test(body.text) ? parseXrayJson(body.text) : parseUriList(body.text),
  uri: body => parseUriList(body.text),
  'xray-json': body => parseXrayJson(body.text),
  manual: body => parseManual(body.fields),
}

function parse(operation) {
  try { return operation() }
  catch (error) {
    if (error instanceof AppError) throw error
    throw invalid('节点内容无法解析，请检查协议、地址及必填字段。')
  }
}

function formFields(fields) {
  if (!isObject(fields) || Object.keys(fields).some(key => !inputFields.has(key))) throw invalid('节点表单内容无效。')
  return fields
}

function nodeKey(node) {
  const { protocol, address, port } = outboundToFields(node.outbound)
  return JSON.stringify([protocol, address.toLowerCase(), Number(port), node.name])
}

function namedNodes(parsed, subscriptionId = null) {
  return parsed.nodes.map(({ name, outbound }) => {
    const { protocol, address, port } = outboundToFields(outbound)
    const label = name === `${protocol} ${address}:${port}` ? protocol.toUpperCase() + ' ' + publicAddress(address) : publicName(name)
    return { id: randomUUID(), name: label || '代理节点', outbound, subscriptionId, retained: false }
  })
}

const listedProbeTargets = Object.values(probeTargets).map(({ id, label }) => ({ id, label }))
const probeFreshnessMs = 15 * 60_000
const latencyErrors = new Set(['连接超时', '节点服务地址无法解析', '无法连接节点端口', '节点服务地址或端口无效'])
const refreshHours = [0, 12, 24, 168]

function snapshotProbe(result) {
  if (!result || !['ok', 'blocked', 'degraded', 'error'].includes(result.status)) return null
  const { region, exitIpMasked } = result
  return {
    status: result.status, latencyMs: Number.isFinite(result.latencyMs) ? Math.round(result.latencyMs) : null,
    statusCode: Number.isInteger(result.statusCode) ? result.statusCode : null,
    reason: ({
      ok: '目标站点已响应', blocked: '地区或访问策略受限', degraded: '目标有响应，状态异常',
      error: result.reason === '请求超时' ? '请求超时' : '连接失败',
    })[result.status],
    ...(/^[A-Z]{2}$/.test(region) && { region }),
    ...(/^(?:\d{1,3}\.\d{1,3}\.\*\.\*|[\da-f]{1,4}:[\da-f]{1,4}::\*)$/i.test(exitIpMasked) && { exitIpMasked }),
  }
}

export function createService({ store, manager, managementPort, loadSubscription = fetchSubscription,
  probeCandidates = probeNodes, probeCurrent = probeActive, measureLatency = measureNodeLatency, now = Date.now }) {
  let state = store.initial
  let pending = Promise.resolve()
  let outstanding = false
  let closing = false
  let changingProxy = false
  const activeProbes = new Map()
  const results = new Map()
  const latencies = new Map()
  const latencyShutdown = new AbortController()
  const refreshes = new Map()
  const actions = []
  let guardTask
  let checkContext
  const guardMetrics = { lastCheckedAt: null, consecutiveFailures: 0, switchCount: 0, lastReason: null, lastSwitchReason: null }
  const scheduler = createGuardScheduler({
    getGuardSettings: () => proxyEnabled() && !changingProxy ? state.guard ?? defaultGuard : defaultGuard,
    checkGuard,
    getSubscriptions: () => state.subscriptions,
    refreshSubscription: id => refreshSubscription(id, { automatic: true }),
    onRefreshError: () => record('定时刷新订阅失败，已有节点继续保留'),
    now,
  })
  function record(text) {
    actions.push(new Date(now()).toISOString() + ' ' + text)
    if (actions.length > 100) actions.shift()
  }
  function serialize(operation) {
    if (closing) throw new AppError(503, 'APP_STOPPING', '应用正在停止。')
    const next = pending.then(operation)
    pending = next.catch(() => {})
    return next
  }
  function proxyEnabled() {
    return state.proxyEnabled !== false
  }
  function requireProxyEnabled() {
    if (!proxyEnabled()) throw new AppError(409, 'PROXY_DISABLED', '请先开启代理服务。')
    if (changingProxy) throw new AppError(409, 'PROXY_TRANSITION', '代理服务正在切换，请稍后重试。')
  }
  async function commit(candidate, description) {
    if (candidate.nodes.length > maxNodes) throw invalid('最多可同时保留 60 个节点，请先删除不使用的节点。')
    const previous = state
    const proxyShape = data => JSON.stringify({
      routing: data.routing, activeNodeId: data.activeNodeId,
      nodes: data.nodes.map(n => [n.id, n.outbound]).sort(([a], [b]) => a.localeCompare(b)),
    })
    const affectsProxy = proxyShape(previous) !== proxyShape(candidate)
    try {
      if (affectsProxy && proxyEnabled()) await manager.apply(candidate, previous, store.save)
      else {
        if (affectsProxy) await manager.validate(candidate)
        await store.save(candidate)
      }
    } catch (error) {
      record('应用变更失败，请查看内核运行状态')
      throw error
    }
    state = candidate
    if (affectsProxy) {
      const old = new Map(previous.nodes.map(node => [node.id, JSON.stringify(node.outbound)]))
      const selectedChanged = candidate.nodes.some(node =>
        [candidate.activeNodeId, candidate.routing.aiNodeId].includes(node.id) && old.get(node.id) !== JSON.stringify(node.outbound))
      if (previous.activeNodeId !== candidate.activeNodeId ||
          JSON.stringify(previous.routing) !== JSON.stringify(candidate.routing) || selectedChanged) activeProbes.clear()
      for (const node of candidate.nodes) {
        if (old.get(node.id) === JSON.stringify(node.outbound)) continue
        results.delete(node.id)
        latencies.delete(node.id)
      }
      const ids = new Set(candidate.nodes.map(node => node.id))
      for (const id of old.keys()) {
        if (ids.has(id)) continue
        results.delete(id)
        latencies.delete(id)
      }
    }
    record(description)
  }
  function getNode(id) {
    if (!isId(id)) throw invalid('节点标识无效。')
    const value = state.nodes.find(node => node.id === id)
    if (!value) throw missing('这个节点已不存在。')
    return value
  }
  function getSubscription(id) {
    if (!isId(id)) throw invalid('订阅标识无效。')
    const value = state.subscriptions.find(sub => sub.id === id)
    if (!value) throw missing('这个订阅已不存在。')
    return value
  }
  function status() {
    const { running, version } = manager.status()
    const { uptimeSec = 0, statsSupported = false } = manager.trafficStatus?.() ?? {}
    const { activeNodeId, previousNodeId, routing } = state
    const ai = routing.aiPolicyEnabled && state.nodes.find(node => node.id === routing.aiNodeId)
    const cloudflare = ai && results.get(ai.id)?.cloudflare
    return { running, proxyEnabled: proxyEnabled(), version, uptimeSec, statsSupported, activeNodeId, previousNodeId, routing,
      probeTargets: listedProbeTargets,
      activeProbe: activeProbes.get('openai') ?? null, activeProbes: Object.fromEntries(activeProbes),
      aiNode: ai ? { id: ai.id, name: ai.name, protocol: ai.outbound.protocol, region: cloudflare?.region ?? null } : null,
      aiNodeName: state.nodes.find(node => node.id === routing.aiNodeId)?.name ?? null,
      guard: guard(),
      activeNodeName: state.nodes.find(node => node.id === activeNodeId)?.name ?? null,
      previousNodeName: state.nodes.find(node => node.id === previousNodeId)?.name ?? null,
      proxyAddress: 'http://127.0.0.1:' + routing.proxyPort,
      socksAddress: routing.socksEnabled ? 'socks5://127.0.0.1:' + routing.socksPort : null }
  }
  function setProxyEnabled(body) {
    if (!isObject(body) || typeof body.enabled !== 'boolean' || Object.keys(body).some(key => key !== 'enabled')) {
      throw invalid('请选择开启或关闭代理服务。')
    }
    return serialize(async () => {
      const enabled = body.enabled
      const changed = proxyEnabled() !== enabled
      const wasRunning = manager.status().running
      if (!changed && wasRunning === enabled) return status()

      changingProxy = true
      activeProbes.clear()
      checkContext = undefined
      guardMetrics.consecutiveFailures = 0
      guardMetrics.lastReason = null
      scheduler.reschedule()
      const candidate = { ...state, proxyEnabled: enabled }
      const restore = async () => {
        if (wasRunning) await manager.start(state)
        else await manager.stop()
        if (manager.status().running !== wasRunning) throw new Error('Proxy state did not recover')
      }
      try {
        try {
          if (enabled) await manager.start(candidate)
          else await manager.stop()
          if (manager.status().running !== enabled) throw new AppError(502, 'PROXY_TRANSITION_FAILED', '代理未达到请求的运行状态。')
        } catch (error) {
          await restore().catch(() => { record('代理启停失败后未能恢复先前运行状态') })
          throw error
        }
        if (changed) {
          try { await store.save(candidate) }
          catch {
            try { await restore() }
            catch {
              record('代理开关未保存，恢复先前运行状态失败')
              throw new AppError(502, 'PROXY_STATE_RESTORE_FAILED', '代理开关未保存，先前运行状态也未恢复。')
            }
            throw new AppError(502, 'PROXY_STATE_NOT_SAVED', '代理开关未保存，已恢复先前运行状态。')
          }
        }
        state = candidate
        record(enabled ? '已开启代理服务' : '已关闭代理服务')
      } finally {
        changingProxy = false
        scheduler.reschedule()
      }
      return status()
    })
  }
  function nodes() {
    return state.nodes.map(node => {
      const raw = outboundToFields(node.outbound)
      const fields = { name: node.name, protocol: raw.protocol, port: raw.port }
      for (const key of ['method', 'flow', 'security', 'transport', 'fingerprint', 'alterId', 'cipher']) {
        if (raw[key] !== undefined) fields[key] = raw[key]
      }
      const probes = results.get(node.id) ?? {}
      return { id: node.id, name: node.name, protocol: raw.protocol, port: raw.port,
        addressSummary: publicAddress(raw.address), fields, subscriptionId: node.subscriptionId,
        sourceName: state.subscriptions.find(sub => sub.id === node.subscriptionId)?.name ?? '手动',
        retained: node.retained, latency: latencies.get(node.id) ?? null, probe: probes.openai ?? null, probes,
        region: probes.cloudflare?.region ?? null, lastExitIpMasked: probes.cloudflare?.exitIpMasked ?? null }
    })
  }
  async function importNodes(body) {
    if (!Object.hasOwn(modes, body.mode)) throw invalid('请选择导入格式。')
    if (body.mode === 'manual') formFields(body.fields)
    else if (typeof body.text !== 'string' || !body.text.trim()) throw invalid('请输入节点内容。')
    const parsed = parse(() => modes[body.mode](body))
    return serialize(async () => {
      const keys = new Set(state.nodes.filter(node => !node.subscriptionId).map(nodeKey))
      const added = namedNodes(parsed).filter(node => {
        const key = nodeKey(node)
        if (keys.has(key)) return false
        keys.add(key)
        return true
      })
      if (added.length) await commit({ ...state, nodes: [...state.nodes, ...added] }, '已导入代理节点')
      return { added: added.length, skipped: parsed.skipped + parsed.nodes.length - added.length }
    })
  }
  function edit(id, body) {
    const patch = formFields(body.fields)
    return serialize(async () => {
      const old = getNode(id)
      const oldFields = outboundToFields(old.outbound)
      const fields = { name: old.name, ...oldFields }
      if (patch.protocol && patch.protocol !== fields.protocol) throw invalid('请为另一种协议新增节点。')
      for (const [key, value] of Object.entries(patch)) {
        if (value !== '' || !editFields.has(key)) fields[key] = value
      }
      const actual = Object.keys(patch).some(key => key !== 'name' && fields[key] !== oldFields[key])
      const item = actual ? parse(() => parseManual(fields)).nodes[0] : { name: fields.name, outbound: old.outbound }
      const saved = { ...old, name: publicName(item.name) || old.name, outbound: item.outbound }
      await commit({ ...state, nodes: state.nodes.map(node => node.id === id ? saved : node) }, '已更新代理节点')
      return { id }
    })
  }
  function remove(id) {
    return serialize(async () => {
      getNode(id)
      if (state.activeNodeId === id) throw conflict('请切换到其他节点后再删除当前节点。')
      await commit({ ...state, previousNodeId: state.previousNodeId === id ? null : state.previousNodeId,
        routing: state.routing.aiNodeId === id ? { ...state.routing, aiNodeId: null, aiPolicyEnabled: false } : state.routing,
        nodes: state.nodes.filter(node => node.id !== id) }, '已删除代理节点')
      return { ok: true }
    })
  }
  async function select(id) {
    getNode(id)
    if (state.activeNodeId !== id) await commit({ ...state, activeNodeId: id, previousNodeId: state.activeNodeId }, '已切换代理节点')
    return status()
  }
  function rollback() {
    return serialize(() => {
      if (!state.previousNodeId) throw conflict('还没有可以切回的节点。')
      return select(state.previousNodeId)
    })
  }
  function probeOperation(action) {
    if (closing) throw new AppError(503, 'APP_STOPPING', '应用正在停止。')
    if (outstanding) throw conflict('已有一次测速或连通性检测正在运行。')
    outstanding = true
    return Promise.resolve().then(action).finally(() => { outstanding = false })
  }
  function validateProbeIds(ids) {
    if (!Array.isArray(ids) || ids.length > maxNodes || ids.some(id => !isId(id))) throw invalid('请选择有效节点。')
  }
  function selectedNodes(ids) {
    return ids.length ? [...new Set(ids)].map(getNode) : state.nodes
  }
  function latency(body) {
    if (Object.keys(body).some(key => key !== 'ids')) throw invalid('节点测速只接受已保存的节点标识。')
    const { ids = [] } = body
    validateProbeIds(ids)
    return probeOperation(async () => {
      const selected = selectedNodes(ids)
      if (!selected.length) return { results: [] }
      const measured = await measureLatency(selected, { signal: latencyShutdown.signal })
      const checkedAt = new Date(now()).toISOString()
      const current = new Map(state.nodes.map(node => [node.id, node]))
      const original = new Map(selected.map(node => [node.id, node]))
      const measurements = measured.map(item => {
        const ok = item.status === 'ok' && Number.isFinite(item.latencyMs) && item.latencyMs >= 0
        const reason = latencyErrors.has(item.reason) ? item.reason : '连接失败'
        const result = { status: ok ? 'ok' : 'error', latencyMs: ok ? Math.round(item.latencyMs) : null,
          reason: ok ? 'TCP 已连接' : reason }
        if (original.has(item.nodeId) && current.get(item.nodeId) === original.get(item.nodeId)) {
          latencies.set(item.nodeId, { ...result, checkedAt })
        }
        return { nodeId: item.nodeId, ...result }
      })
      return { results: measurements }
    })
  }
  async function throughRunningProxy(selected, target) {
    requireProxyEnabled()
    const endpoint = manager.probeEndpoint()
    if (!endpoint) throw new AppError(503, 'PROBE_UNAVAILABLE', '内核未就绪，无法检测节点。')
    const detected = await probeCandidates(selected, endpoint, { target })
    requireProxyEnabled()
    const latest = manager.probeEndpoint()
    if (latest?.port !== endpoint.port || latest.secret !== endpoint.secret) {
      throw conflict('测速期间内核已重载，请重新检测节点。')
    }
    return detected
  }
  async function measure(selected, target, { userRequested = false } = {}) {
    if (!selected.length) return []
    if (changingProxy) throw new AppError(409, 'PROXY_TRANSITION', '代理服务正在切换，请稍后重试。')
    const { proxyPort, socksPort } = state.routing
    const detected = userRequested && !proxyEnabled()
      ? await manager.withProbeEndpoint(selected, (endpoint, signal) => probeCandidates(selected, endpoint, { target, signal }),
        { excludePorts: [proxyPort, socksPort] })
      : await throughRunningProxy(selected, target)
    const checkedAt = new Date(now()).toISOString()
    return detected.map(item => {
      const result = snapshotProbe(item)
      if (result && state.nodes.find(node => node.id === item.nodeId) === selected.find(node => node.id === item.nodeId)) {
        results.set(item.nodeId, { ...results.get(item.nodeId), [target]: { ...result, checkedAt } })
      }
      return { nodeId: item.nodeId, ...result }
    })
  }
  function probe(body) {
    const { id: target } = resolveProbeTarget(body.target)
    const ids = body.ids ?? []
    validateProbeIds(ids)
    return probeOperation(async () => ({ target, results: await measure(selectedNodes(ids), target, { userRequested: true }) }))
  }
  function recentResult(id, metric) {
    const result = metric === 'latency' ? latencies.get(id) : results.get(id)?.[metric]
    return result && now() - Date.parse(result.checkedAt) <= probeFreshnessMs ? result : null
  }
  function fastest(metric, nodes = state.nodes) {
    let winner = null
    for (const { id } of nodes) {
      const result = recentResult(id, metric)
      if (result?.status !== 'ok' || !Number.isFinite(result.latencyMs) || result.latencyMs < 0) continue
      if (!winner || result.latencyMs < winner.latencyMs) winner = { id, latencyMs: result.latencyMs }
    }
    return winner
  }
  async function activateFastest(body) {
    const { method = 'site' } = body
    if (!['latency', 'site'].includes(method)) throw invalid('请选择有效的测速方式。')
    const metric = method === 'latency' ? 'latency' : resolveProbeTarget(body.target ?? 'cloudflare').id
    if (body.probeFirst !== undefined && typeof body.probeFirst !== 'boolean') throw invalid('请选择是否先测速。')
    if (body.probeFirst && !fastest(metric)) {
      if (method === 'latency') await latency({})
      else await probe({ target: metric })
    }
    return serialize(() => {
      const candidate = fastest(metric)
      if (!candidate) throw conflict(method === 'latency' ? '暂无可用的节点延迟结果，请先测速。' : '暂无可用的站点检测结果，请先检测或选择其他站点。')
      return select(candidate.id)
    })
  }
  function pruneDead(body) {
    const { id: target } = resolveProbeTarget(body.target ?? 'cloudflare')
    return serialize(async () => {
      const protectedIds = [state.activeNodeId, state.routing.aiNodeId].filter(Boolean)
      const removed = new Set(state.nodes.filter(node => !protectedIds.includes(node.id) &&
        ['error', 'blocked'].includes(recentResult(node.id, target)?.status)).map(node => node.id))
      if (removed.size) await commit({ ...state,
        nodes: state.nodes.filter(node => !removed.has(node.id)),
        previousNodeId: removed.has(state.previousNodeId) ? null : state.previousNodeId,
      }, '已清理 ' + removed.size + ' 个不可达节点')
      return { removed: removed.size, removedCount: removed.size, protectedIds: [...new Set(protectedIds)] }
    })
  }
  function evaluate(snapshot, host) {
    return typeof manager.evaluateDomainRule === 'function' ? manager.evaluateDomainRule(snapshot, host) : evaluateDomainRule(snapshot, host)
  }
  async function testRoute(body) {
    const result = await evaluate(state, body.host)
    const action = ({ 'ai-proxy': 'ai', proxy: 'main' })[result.action] ?? result.action
    return { ...result, action, rule: result.matchedRule }
  }
  function testActive(body = {}) {
    const target = resolveProbeTarget(body.target)
    requireProxyEnabled()
    return probeOperation(async () => {
      const started = state
      const { mode, proxyPort } = started.routing
      const decision = await evaluate(started, target.host)
      requireProxyEnabled()
      if (state !== started) throw conflict('分流配置已变化，请重新检测。')
      const aiRoute = decision.action === 'ai-proxy'
      if (!aiRoute && mode !== 'direct' && !started.activeNodeId) throw conflict('请先选择一个代理节点。')
      if (mode === 'domains' && !aiRoute && decision.action !== 'proxy') {
        throw conflict('当前分流规则未将此目标交给选中的节点。可更换检测目标，或对节点执行站点连通性检测。')
      }
      if (!manager.status().running) throw new AppError(503, 'PROXY_UNAVAILABLE', '独立代理尚未就绪。')
      const checked = snapshotProbe(await probeCurrent(proxyPort, { target: target.id }))
      requireProxyEnabled()
      const route = aiRoute ? 'ai-node' : mode === 'direct' ? 'direct' : mode === 'bypass-cn' ? 'routing-policy' : 'selected-node'
      const result = { ...checked, route }
      if (state === started) activeProbes.set(target.id, result)
      return { target: target.id, result }
    })
  }
  async function download(url) {
    try {
      const result = await loadSubscription(url)
      if (!result.nodes.length) throw new Error('empty subscription')
      return result
    } catch { throw new AppError(422, 'SUBSCRIPTION_UNAVAILABLE', '订阅拉取失败或格式无法识别。请检查链接与网络。') }
  }
  function mergeSubscription(input, parsed) {
    const old = state.nodes.filter(node => node.subscriptionId === input.id)
    const byKey = new Map(old.map(node => [nodeKey(node), node]))
    const protectedIds = new Set([state.activeNodeId, state.previousNodeId, state.routing.aiNodeId])
    const incoming = []
    const keys = new Set()
    for (const node of namedNodes(parsed, input.id)) {
      const key = nodeKey(node)
      if (keys.has(key)) continue
      keys.add(key)
      const match = byKey.get(key)
      if (match && protectedIds.has(match.id) && JSON.stringify(node.outbound) !== JSON.stringify(match.outbound)) {
        incoming.push({ ...match, retained: true })
      } else incoming.push(match ? { ...node, id: match.id } : node)
    }
    const retained = old.filter(node => protectedIds.has(node.id) && !keys.has(nodeKey(node)))
    const updated = { ...input, updatedAt: new Date(now()).toISOString(), userinfo: parsed.userinfo ?? null }
    return {
      ...state, subscriptions: [...state.subscriptions.filter(sub => sub.id !== input.id), updated],
      nodes: [...state.nodes.filter(node => node.subscriptionId !== input.id), ...incoming,
        ...retained.map(node => ({ ...node, retained: true }))],
    }
  }
  function subscriptions() {
    return state.subscriptions.map(sub => {
      const list = state.nodes.filter(node => node.subscriptionId === sub.id)
      return { id: sub.id, name: sub.name, urlSummary: 'https://[已隐藏]', nodeCount: list.length,
        updatedAt: sub.updatedAt, lastRefreshedAt: sub.updatedAt, retainedCount: list.filter(node => node.retained).length,
        autoRefreshHours: sub.autoRefreshHours ?? 0, userinfo: sub.userinfo ?? null }
    })
  }
  async function addSubscription(body) {
    const name = publicName(body.name)
    if (!name) throw invalid('请填写订阅名称。')
    if (state.subscriptions.length >= maxSubscriptions) throw conflict('订阅数量已达到上限。')
    const url = parse(() => validateSubscriptionUrl(body.url))
    const parsed = await download(url)
    return serialize(async () => {
      if (state.subscriptions.length >= maxSubscriptions) throw conflict('订阅数量已达到上限。')
      if (state.subscriptions.some(sub => sub.url === url)) throw conflict('这条订阅已添加，可直接刷新。')
      const id = randomUUID()
      await commit(mergeSubscription({ id, name, url }, parsed), '已添加订阅')
      return { id, added: parsed.nodes.length, skipped: parsed.skipped }
    })
  }
  function refreshSubscription(id, { automatic = false } = {}) {
    const currentWork = refreshes.get(id)
    if (currentWork) return automatic ? currentWork : currentWork.then(result => result ?? refreshSubscription(id))
    const work = serialize(() => getSubscription(id)).then(async started => {
      if (automatic && !subscriptionNeedsRefresh(started, now())) return
      const parsed = await download(started.url)
      return serialize(async () => {
        const current = getSubscription(id)
        if (automatic && !subscriptionNeedsRefresh(current, now())) return
        const candidate = mergeSubscription(current, parsed)
        await commit(candidate, automatic ? '已定时刷新订阅' : '已刷新订阅')
        return { added: parsed.nodes.length, skipped: parsed.skipped,
          retained: candidate.nodes.filter(node => node.subscriptionId === id && node.retained).length }
      })
    }).finally(() => refreshes.delete(id))
    refreshes.set(id, work)
    return work
  }
  function patchSubscription(id, body) {
    if (Object.keys(body).some(key => !['name', 'autoRefreshHours'].includes(key))) throw invalid('订阅更新字段无效。')
    const patch = {}
    if (Object.hasOwn(body, 'name')) {
      patch.name = publicName(body.name)
      if (!patch.name) throw invalid('请填写订阅名称。')
    }
    if (Object.hasOwn(body, 'autoRefreshHours')) {
      if (!refreshHours.includes(body.autoRefreshHours)) throw invalid('请选择有效的自动更新周期。')
      patch.autoRefreshHours = body.autoRefreshHours
    }
    return serialize(async () => {
      getSubscription(id)
      await commit({ ...state, subscriptions: state.subscriptions.map(sub => sub.id === id ? { ...sub, ...patch } : sub) }, '已更新订阅设置')
      return { subscription: subscriptions().find(sub => sub.id === id) }
    })
  }
  function removeSubscription(id, body = {}) {
    if (body.removeNodes !== undefined && typeof body.removeNodes !== 'boolean') throw invalid('请选择是否移除订阅节点。')
    return serialize(async () => {
      getSubscription(id)
      const retained = new Set([state.activeNodeId, state.previousNodeId, state.routing.aiNodeId])
      await commit({
        ...state, subscriptions: state.subscriptions.filter(sub => sub.id !== id),
        nodes: state.nodes.filter(node => body.removeNodes === false || node.subscriptionId !== id || retained.has(node.id))
          .map(node => node.subscriptionId === id ? { ...node, subscriptionId: null, retained: false } : node),
      }, '已移除订阅')
      return { ok: true }
    })
  }
  function updateRouting(body) {
    return serialize(async () => {
      const routing = validateRouting({ ...state.routing, ...body }, managementPort)
      if (routing.aiNodeId) getNode(routing.aiNodeId)
      if (routing.aiPolicyEnabled && !routing.aiNodeId) throw invalid('请先选择 AI 专用节点。')
      if (routing.aiPolicyEnabled && !routing.aiGroups.length) throw invalid('请至少选择一个 AI 服务组。')
      await commit({ ...state, routing }, '已保存分流设置')
      return { routing: state.routing }
    })
  }
  async function switchMode(body) {
    const { mode } = body
    if (!['all', 'bypass-cn', 'domains', 'direct'].includes(mode)) throw invalid('请选择有效的代理模式。')
    const { id: target } = resolveProbeTarget(body.target ?? 'cloudflare')
    if (proxyEnabled() && !changingProxy && mode !== 'direct' && mode !== state.routing.mode && !state.activeNodeId &&
        !fastest(target) && state.nodes.length) {
      await probe({ target })
    }
    return serialize(async () => {
      if (mode === state.routing.mode) return status()
      const routing = validateRouting({ ...state.routing, mode }, managementPort)
      let { activeNodeId } = state
      if (mode !== 'direct' && !activeNodeId) {
        activeNodeId = fastest(target)?.id
        if (!activeNodeId && proxyEnabled()) throw conflict('请先导入节点并测速，或手动选择一个节点。')
      }
      await commit({ ...state, routing, activeNodeId: activeNodeId ?? null }, '已切换代理模式')
      return status()
    })
  }
  async function traffic() {
    const result = await manager.traffic?.() ?? { supported: false, running: manager.status().running,
      uptimeSec: 0, upBps: 0, downBps: 0, totalUpBytes: 0, totalDownBytes: 0, series: [] }
    return { ...result, available: result.supported,
      totals: { uplink: result.totalUpBytes, downlink: result.totalDownBytes },
      rates: { uplink: result.upBps, downlink: result.downBps },
      samples: result.series.map(({ ts, upBps, downBps }) => ({ at: ts, uplink: upBps, downlink: downBps })) }
  }
  function guard() {
    return { ...(state.guard ?? defaultGuard), ...guardMetrics,
      lastCheckAt: guardMetrics.lastCheckedAt, failoversCount: guardMetrics.switchCount,
      paused: !proxyEnabled() && Boolean(state.guard?.enabled) }
  }
  function patchGuard(body) {
    return serialize(async () => {
      const settings = validateGuard({ ...(state.guard ?? defaultGuard), ...body })
      if (JSON.stringify(settings) !== JSON.stringify(state.guard)) {
        await commit({ ...state, guard: settings }, '已更新自动故障转移设置')
        guardMetrics.consecutiveFailures = 0
        guardMetrics.lastReason = null
        checkContext = undefined
        scheduler.reschedule()
      }
      return guard()
    })
  }
  async function runGuard() {
    const started = state
    const settings = started.guard ?? defaultGuard
    const current = started.nodes.find(node => node.id === started.activeNodeId)
    if (!proxyEnabled() || changingProxy || !settings.enabled || started.routing.mode === 'direct' || !current ||
        !manager.status().running || outstanding) return
    const context = JSON.stringify([current.id, current.outbound, started.routing.mode, settings])
    if (checkContext !== context) {
      checkContext = context
      guardMetrics.consecutiveFailures = 0
      guardMetrics.lastReason = null
    }
    await probeOperation(async () => {
      const [checked] = await measure([current], settings.target)
      if (state !== started || !checked?.status) return
      guardMetrics.lastCheckedAt = new Date(now()).toISOString()
      if (checked.status === 'ok') {
        guardMetrics.consecutiveFailures = 0
        guardMetrics.lastReason = '主节点通过连通性检测'
        return
      }
      const failures = Math.min(settings.failureThreshold, guardMetrics.consecutiveFailures + 1)
      guardMetrics.consecutiveFailures = failures
      guardMetrics.lastReason = '主节点未通过连通性检测'
      if (failures < settings.failureThreshold) return
      const candidates = started.nodes.filter(node => node.id !== current.id)
      const checkedCandidates = await measure(candidates, settings.target)
      return serialize(async () => {
        if (state !== started) return
        const verified = new Set(checkedCandidates.filter(result => result.status === 'ok').map(result => result.nodeId))
        const candidate = fastest(settings.target, candidates.filter(node => verified.has(node.id)))
        if (!candidate) {
          guardMetrics.lastReason = '本轮无可用备用节点'
          record('自动故障转移未找到可用备用节点')
          return
        }
        await select(candidate.id)
        guardMetrics.switchCount++
        guardMetrics.consecutiveFailures = 0
        guardMetrics.lastReason = '连续 ' + failures + ' 次检测失败，已切换至 ' + candidate.latencyMs + ' ms 的可用节点'
        guardMetrics.lastSwitchReason = guardMetrics.lastReason
        record('自动故障转移：' + guardMetrics.lastReason)
      })
    })
  }
  function checkGuard() {
    if (!guardTask) {
      const started = state
      guardTask = runGuard().catch(() => {
        if (state !== started || !proxyEnabled() || changingProxy) return
        guardMetrics.lastReason = '本轮巡检未完成'
        record('自动故障转移巡检未完成')
      }).finally(() => { guardTask = undefined })
    }
    return guardTask
  }
  function restart() {
    return serialize(async () => {
      requireProxyEnabled()
      await manager.restart(state)
      activeProbes.clear()
      record('已重启独立 Xray')
      return status()
    })
  }

  return { status, setProxyEnabled, nodes, importNodes, edit, remove, activate: id => serialize(() => select(id)), rollback,
    latency, probe, activateFastest, pruneDead, testActive, subscriptions, addSubscription, refreshSubscription, patchSubscription, removeSubscription,
    routing: () => state.routing, updateRouting, switchMode, testRoute, traffic, guard, patchGuard, checkGuard,
    startGuard: () => scheduler.start(), restart,
    logs: () => [...(manager.logs?.() ?? []), ...actions].sort().slice(-100),
    async close() {
      closing = true
      latencyShutdown.abort(new AppError(503, 'APP_STOPPING', '应用正在停止。'))
      await scheduler.close()
      await pending
    } }
}
