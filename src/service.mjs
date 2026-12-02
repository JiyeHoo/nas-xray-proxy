import { randomUUID } from 'node:crypto'
import { AppError, invalid, missing, conflict } from './errors.mjs'
import { isId, isObject, maxNodes, maxSubscriptions, validateRouting } from './store.mjs'
import { publicAddress, publicName } from './redact.mjs'
import { parseUriList, parseXrayJson, parseManual, fetchSubscription, validateSubscriptionUrl, outboundToFields } from './parsers/index.mjs'
import { probeNodes, probeActive } from './xray/prober.mjs'
import { routesThroughNode } from './xray/compiler.mjs'
import { probeTargets, resolveProbeTarget } from './xray/probe-targets.mjs'

const inputFields = new Set(['name', 'protocol', 'address', 'port', 'password', 'uuid', 'method', 'flow', 'security',
  'transport', 'sni', 'fingerprint', 'publicKey', 'shortId', 'path', 'host', 'serviceName', 'alterId', 'cipher'])
const editFields = new Set(['address', 'password', 'uuid', 'publicKey', 'shortId'])
const modes = {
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

function snapshotProbe(result) {
  if (!result || !['ok', 'blocked', 'degraded', 'error'].includes(result.status)) return null
  return {
    status: result.status, latencyMs: Number.isFinite(result.latencyMs) ? Math.round(result.latencyMs) : null,
    statusCode: Number.isInteger(result.statusCode) ? result.statusCode : null,
    reason: ({
      ok: '目标站点已响应', blocked: '地区或访问策略受限', degraded: '目标有响应，状态异常',
      error: result.reason === '请求超时' ? '请求超时' : '连接失败',
    })[result.status],
  }
}

export function createService({ store, manager, managementPort, loadSubscription = fetchSubscription,
  probeCandidates = probeNodes, probeCurrent = probeActive }) {
  let state = store.initial
  let pending = Promise.resolve()
  let outstanding = false
  let closing = false
  const activeProbes = new Map()
  const results = new Map()
  const actions = []
  function record(text) {
    actions.push(new Date().toISOString() + ' ' + text)
    if (actions.length > 100) actions.shift()
  }
  function serialize(operation) {
    if (closing) throw new AppError(503, 'APP_STOPPING', '应用正在停止。')
    const next = pending.then(operation)
    pending = next.catch(() => {})
    return next
  }
  async function commit(candidate, description) {
    if (candidate.nodes.length > maxNodes) throw invalid('最多可同时保留 60 个节点，请先删除不使用的节点。')
    const previous = state
    const proxyShape = data => JSON.stringify({
      routing: data.routing, activeNodeId: data.activeNodeId, nodes: data.nodes.map(n => [n.id, n.outbound]),
    })
    const affectsProxy = proxyShape(previous) !== proxyShape(candidate)
    try {
      if (affectsProxy) await manager.apply(candidate, previous, store.save)
      else store.save(candidate)
    } catch (error) {
      record('应用变更失败，请查看内核运行状态')
      throw error
    }
    state = candidate
    if (affectsProxy) {
      const old = new Map(previous.nodes.map(node => [node.id, JSON.stringify(node.outbound)]))
      const current = candidate.nodes.find(node => node.id === candidate.activeNodeId)
      if (previous.activeNodeId !== candidate.activeNodeId ||
          JSON.stringify(previous.routing) !== JSON.stringify(candidate.routing) ||
          (current && old.get(current.id) !== JSON.stringify(current.outbound))) activeProbes.clear()
      for (const node of candidate.nodes) {
        if (old.get(node.id) !== JSON.stringify(node.outbound)) results.delete(node.id)
      }
      for (const id of results.keys()) {
        if (!candidate.nodes.some(node => node.id === id)) results.delete(id)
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
    const { activeNodeId, previousNodeId, routing } = state
    return { running, version, activeNodeId, previousNodeId, routing, probeTargets: listedProbeTargets,
      activeProbe: activeProbes.get('openai') ?? null, activeProbes: Object.fromEntries(activeProbes),
      activeNodeName: state.nodes.find(node => node.id === activeNodeId)?.name ?? null,
      previousNodeName: state.nodes.find(node => node.id === previousNodeId)?.name ?? null,
      proxyAddress: 'http://127.0.0.1:' + routing.proxyPort,
      socksAddress: routing.socksEnabled ? 'socks5://127.0.0.1:' + routing.socksPort : null }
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
        retained: node.retained, probe: probes.openai ?? null, probes }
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
    if (outstanding) throw conflict('已有一次连通性检测正在运行。')
    outstanding = true
    return Promise.resolve().then(action).finally(() => { outstanding = false })
  }
  function probe(body) {
    const { id: target } = resolveProbeTarget(body.target)
    const ids = body.ids ?? []
    if (!Array.isArray(ids) || ids.length > maxNodes || ids.some(id => !isId(id))) throw invalid('请选择有效节点。')
    return probeOperation(async () => {
      const selected = ids.length ? [...new Set(ids)].map(getNode) : state.nodes
      if (!selected.length) return { target, results: [] }
      const endpoint = manager.probeEndpoint()
      if (!endpoint) throw new AppError(503, 'PROBE_UNAVAILABLE', '内核未就绪，无法检测节点。')
      const detected = await probeCandidates(selected, endpoint, { target })
      return { target, results: detected.map(item => {
        const result = snapshotProbe(item)
        if (result && state.nodes.find(node => node.id === item.nodeId) === selected.find(node => node.id === item.nodeId)) {
          results.set(item.nodeId, { ...results.get(item.nodeId), [target]: result })
        }
        return { nodeId: item.nodeId, ...result }
      }) }
    })
  }
  function testActive(body = {}) {
    const target = resolveProbeTarget(body.target)
    return probeOperation(async () => {
      const started = state
      const { mode, proxyPort } = started.routing
      if (mode !== 'direct' && !started.activeNodeId) throw conflict('请先选择一个代理节点。')
      if (mode === 'domains' && !routesThroughNode(started.routing, target.host)) {
        throw conflict('当前分流规则未将此目标交给选中的节点。可更换检测目标，或对节点单独测速。')
      }
      if (!manager.status().running) throw new AppError(503, 'PROXY_UNAVAILABLE', '独立代理尚未就绪。')
      const checked = snapshotProbe(await probeCurrent(proxyPort, { target: target.id }))
      const route = mode === 'direct' ? 'direct' : mode === 'bypass-cn' ? 'routing-policy' : 'selected-node'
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
    const protectedIds = new Set([state.activeNodeId, state.previousNodeId])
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
    const updated = { ...input, updatedAt: new Date().toISOString() }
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
        updatedAt: sub.updatedAt, retainedCount: list.filter(node => node.retained).length }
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
  async function refreshSubscription(id) {
    const sub = getSubscription(id)
    const parsed = await download(sub.url)
    return serialize(async () => {
      getSubscription(id)
      const candidate = mergeSubscription(sub, parsed)
      await commit(candidate, '已刷新订阅')
      return { added: parsed.nodes.length, skipped: parsed.skipped,
        retained: candidate.nodes.filter(node => node.subscriptionId === id && node.retained).length }
    })
  }
  function removeSubscription(id) {
    return serialize(async () => {
      getSubscription(id)
      const retained = new Set([state.activeNodeId, state.previousNodeId])
      await commit({
        ...state, subscriptions: state.subscriptions.filter(sub => sub.id !== id),
        nodes: state.nodes.filter(node => node.subscriptionId !== id || retained.has(node.id))
          .map(node => node.subscriptionId === id ? { ...node, subscriptionId: null, retained: false } : node),
      }, '已移除订阅')
      return { ok: true }
    })
  }
  function updateRouting(body) {
    return serialize(async () => {
      await commit({ ...state, routing: validateRouting({ ...state.routing, ...body }, managementPort) }, '已保存分流设置')
      return { routing: state.routing }
    })
  }
  function restart() {
    return serialize(async () => {
      await manager.restart(state)
      activeProbes.clear()
      record('已重启独立 Xray')
      return status()
    })
  }

  return { status, nodes, importNodes, edit, remove, activate: id => serialize(() => select(id)), rollback,
    probe, testActive, subscriptions, addSubscription, refreshSubscription, removeSubscription,
    routing: () => state.routing, updateRouting, restart, logs: () => [...(manager.logs?.() ?? []), ...actions].slice(-100),
    close() { closing = true; return pending } }
}
