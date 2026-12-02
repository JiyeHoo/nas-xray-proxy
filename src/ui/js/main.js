import {request, nodePath, subPath} from './api.js'
import {
  button, describeProbe, describeProbeRoute, dialogView, empty, escape, importView,
  manualView, nodeFields, nodesView, routingDescription, routingView, sourceView, subForm,
} from './views.js'

const byId = id => document.getElementById(id)
const tabs = [...byId('tabs').querySelectorAll('[role="tab"]')]
const panels = Object.fromEntries(tabs.map(tab => [tab.dataset.tab, byId(tab.getAttribute('aria-controls'))]))
const dialog = byId('dialog')
const themeSelect = byId('theme')
const darkMode = window.matchMedia('(prefers-color-scheme: dark)')
const writeOnly = new Set(['address', 'password', 'uuid', 'publicKey', 'shortId'])
const protocolName = protocol => protocol === 'shadowsocks' ? 'ss' : protocol
const initialMessage = '正在读取代理状态…'
const probePreference = 'nas-xray-proxy-test-target'
const legacyTarget = {id: 'openai', label: 'OpenAI'}

const state = {
  tab: 'nodes',
  status: null,
  nodes: [],
  subscriptions: [],
  routing: null,
  probeTargets: [],
  probeTarget: null,
  filter: {available: false, source: ''},
  busy: initialMessage,
  error: null,
}

let locked = []
let modal = null
let noticeTimer
let openingButton

function applyTheme(choice) {
  document.documentElement.dataset.theme = choice === 'system' ? (darkMode.matches ? 'dark' : 'light') : choice
  themeSelect.value = choice
}

try {
  const saved = localStorage.getItem('nas-xray-proxy-theme')
  applyTheme(['system', 'light', 'dark'].includes(saved) ? saved : 'system')
  state.probeTarget = localStorage.getItem(probePreference)
} catch {
  applyTheme('system')
}

themeSelect.addEventListener('change', () => {
  const theme = themeSelect.value
  applyTheme(theme)
  try {
    localStorage.setItem('nas-xray-proxy-theme', theme)
  } catch {
    // The theme still applies for this visit.
  }
})
darkMode.addEventListener('change', () => {
  if (themeSelect.value === 'system') applyTheme('system')
})

function announce(message) {
  byId('announcement').textContent = message
}

function notice(message, error = false, persistent = false) {
  const element = byId('notice')
  element.textContent = message
  element.classList.toggle('error', error)
  element.hidden = !message
  clearTimeout(noticeTimer)
  if (message && !error && !persistent) noticeTimer = setTimeout(() => { element.hidden = true }, 5500)
}

function errorMessage(error) {
  if (error instanceof TypeError) return '暂时无法连接管理服务，请稍后重试。'
  const message = String(error?.message || '')
    .replace(/(?:https?|ss|vmess|vless|trojan):\/\/\S+/gi, '（链接已隐藏）')
    .replace(/\b[A-Za-z0-9_-]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\b/g, '（标识已隐藏）')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return message.slice(0, 220) || '操作未完成，请重试。'
}

function resultMessage(result, target) {
  const {text} = describeProbe(result)
  const detail = [result?.statusCode && `HTTP ${result.statusCode}`, describeProbeRoute(result?.route)].filter(Boolean).join(' · ')
  return `${target.label} 实测 · ${text}${detail ? `（${detail}）` : ''}`
}

function readRouting(form) {
  const data = new FormData(form)
  return {
    proxyPort: data.get('proxyPort'),
    mode: data.get('mode'),
    socksEnabled: data.has('socksEnabled'),
    socksPort: data.get('socksPort'),
    groups: data.getAll('groups'),
    domains: data.get('domains'),
    unmatched: data.get('unmatched'),
  }
}

function routingPayload(form) {
  const values = readRouting(form)
  return {
    ...values,
    proxyPort: Number(values.proxyPort),
    socksPort: Number(values.socksPort) || state.routing.socksPort || 10821,
    domains: [...new Set(values.domains.split(/[\n,，]/).map(domain => domain.trim()).filter(Boolean))],
  }
}

function focusKey(element) {
  if (!element) return
  if (element.id) return {id:element.id}
  if (element.dataset.action) return {action:element.dataset.action, target:element.dataset.id}
  if (element.name) return {name:element.name, value:element.value}
}

function restoreFocus(root, key) {
  if (!key) return
  let element
  if (key.id) element = byId(key.id)
  else if (key.action) element = [...root.querySelectorAll('[data-action]')].find(item => item.dataset.action === key.action && item.dataset.id === key.target)
  else if (key.name) element = [...root.querySelectorAll('[name]')].find(item => item.name === key.name && item.value === key.value)
  if (element && !element.disabled && !element.closest('[hidden]')) element.focus({preventScroll: true})
}

function render({resetRouting = false} = {}) {
  const panel = panels[state.tab]
  const focus = panel.contains(document.activeElement) ? focusKey(document.activeElement) : null
  const form = byId('routing-form')
  const draft = !resetRouting && form && state.tab === 'routing' ? readRouting(form) : null
  if (!state.status) {
    panel.innerHTML = state.error
      ? `<section class="card">${empty('activity', '暂时无法读取代理状态', state.error, button('重新读取', 'retry', {kind:'primary', glyph:'refresh'}))}</section>`
      : '<section class="card empty"><p class="busy" role="status">正在读取代理状态…</p></section>'
  } else {
    const view = {nodes: nodesView, sources: sourceView, routing: routingView}[state.tab]
    panel.innerHTML = view({...state, busy:null}, draft)
  }
  restoreFocus(panel, focus)
  syncBusyControls()
}

function selectTab(name, {focus = false} = {}) {
  if (!Object.hasOwn(panels, name)) return
  state.tab = name
  for (const tab of tabs) {
    const active = tab.dataset.tab === name
    tab.setAttribute('aria-selected', String(active))
    tab.tabIndex = active ? 0 : -1
    panels[tab.dataset.tab].hidden = !active
    if (active && focus) tab.focus()
  }
  render()
}

byId('tabs').addEventListener('keydown', event => {
  const current = tabs.indexOf(event.target)
  if (current < 0) return
  const next = {
    ArrowRight: (current + 1) % tabs.length,
    ArrowLeft: (current + tabs.length - 1) % tabs.length,
    Home: 0,
    End: tabs.length - 1,
  }[event.key]
  if (next === undefined) return
  event.preventDefault()
  selectTab(tabs[next].dataset.tab, {focus:true})
})

async function loadData() {
  const [status, list, subs, configuration] = await Promise.all([
    request('status'), request('nodes'), request('subscriptions'), request('routing'),
  ])
  state.status = status
  state.nodes = list.nodes
  state.subscriptions = subs.subscriptions
  state.routing = configuration.routing
  state.probeTargets = status.probeTargets?.length ? status.probeTargets : [legacyTarget]
  if (!state.probeTargets.some(target => target.id === state.probeTarget)) {
    const existingPreset = state.routing.mode === 'domains' && ['openai', 'github'].find(id => state.routing.groups?.includes(id))
    state.probeTarget = [existingPreset, 'cloudflare', state.probeTargets[0].id]
      .find(id => state.probeTargets.some(target => target.id === id))
  }
  if (state.filter.source && !state.nodes.some(node => (node.sourceName || '手动') === state.filter.source)) state.filter.source = ''
}

async function initialize() {
  state.busy = initialMessage
  state.error = null
  render()
  try {
    await loadData()
  } catch (error) {
    state.error = errorMessage(error)
  } finally {
    state.busy = null
    render()
  }
}

function syncBusyControls() {
  if (!state.busy) return
  const actions = panels[state.tab].querySelectorAll('button[data-action]:not([data-action^="copy-"]):not([data-action="go-sources"]):not([data-action="reset-filter"]), [data-busy-lock]')
  const fields = dialog.open ? dialog.querySelectorAll('input, select, textarea, button') : []
  for (const element of [...actions, ...fields]) {
    if (!element.disabled) {
      element.disabled = true
      locked.push(element)
    }
  }
}

function setBusy(message) {
  state.busy = message
  if (message) syncBusyControls()
  else {
    for (const element of locked) element.disabled = false
    locked = []
  }
  const inside = byId('dialog-busy')
  if (inside) {
    inside.textContent = message || ''
    inside.hidden = !message
  } else if (message) notice(message, false, true)
  if (message) announce(message)
}

const post = (path, body = {}) => request(path, {method:'POST', body})
const patch = (path, body) => request(path, {method:'PATCH', body})
const remove = path => request(path, {method:'DELETE'})

async function perform(task, {progress = '正在处理…', success, refresh = true, dialogAction = false, routingAction = false} = {}) {
  if (state.busy) return
  const clicked = focusKey(document.activeElement)
  const errorId = dialogAction ? 'dialog-error' : (routingAction ? 'routing-error' : null)
  const errorBox = errorId && byId(errorId)
  if (errorBox) errorBox.hidden = true
  setBusy(progress)
  let completed = false
  let result
  try {
    result = await task()
    completed = true
    if (refresh) await loadData()
    if (dialogAction) dialog.close()
    setBusy(null)
    if (refresh) render({resetRouting: routingAction})
    if (dialogAction) restoreFocus(panels[state.tab], openingButton)
    else restoreFocus(panels[state.tab], clicked)
    const message = typeof success === 'function' ? success(result) : success
    notice(message || '')
  } catch (error) {
    setBusy(null)
    const message = completed ? '操作已提交，暂时无法更新页面状态。请重新打开页面核对。' : errorMessage(error)
    if (completed && dialogAction) dialog.close()
    if (errorBox?.isConnected && !completed) {
      errorBox.textContent = message
      errorBox.hidden = false
    } else notice(message, true)
    if (errorBox && !dialogAction && !completed) notice('', false)
  }
}

function openDialog(title, body, options = {}) {
  openingButton = focusKey(document.activeElement)
  modal = options.context || null
  dialog.innerHTML = dialogView(title, body, options)
  dialog.showModal()
  const focus = dialog.querySelector('input:not(:disabled), textarea, select:not(:disabled)') || byId('dialog-title')
  if (focus) {
    if (focus.tagName === 'H2') focus.setAttribute('tabindex', '-1')
    focus.focus()
  }
}

dialog.addEventListener('cancel', event => {
  if (state.busy) event.preventDefault()
})

dialog.addEventListener('close', () => {
  if (dialog.open) return
  modal = null
  dialog.replaceChildren()
})

function openNode(node) {
  const edit = Boolean(node)
  const protocol = protocolName(node?.fields?.protocol || node?.protocol || 'ss')
  const initial = {...node?.fields, name:node?.name || ''}
  for (const name of writeOnly) delete initial[name]
  if (initial.port == null && node?.port != null) initial.port = node.port
  const context = {kind:'node', id:node?.id, protocol, initial, baseline:null}
  openDialog(edit ? '编辑代理节点' : '新增代理节点', manualView(protocol, initial, edit), {
    submit: edit ? '保存节点' : '添加节点', context,
  })
  context.baseline = Object.fromEntries(new FormData(byId('dialog-form')))
}

function updateNodeFields(form, target) {
  if (modal?.kind !== 'node' || !['protocol', 'transport', 'security'].includes(target.name)) return
  const values = Object.fromEntries(new FormData(form))
  const changeProtocol = target.name === 'protocol'
  if (changeProtocol) {
    modal.protocol = target.value
    const shared = ['name', 'address', 'port']
    for (const name of Object.keys(values)) {
      if (!shared.includes(name)) delete values[name]
    }
  }
  const container = byId('protocol-fields')
  container.innerHTML = nodeFields(modal.protocol, values, !!modal.id)
  for (const password of container.querySelectorAll('input[type="password"]')) password.value = values[password.name] || ''
  if (!changeProtocol) form.elements.namedItem(target.name)?.focus()
}

function confirm(title, message, action, {danger = false, submit = '确认'} = {}) {
  openDialog(title, `<p>${escape(message)}</p>`, {submit, danger, context: {kind:'confirm', ...action}})
}

function importMessage(result) {
  const added = Number(result?.added) || 0
  const skipped = Number(result?.skipped) || 0
  return `已导入 ${added} 个节点${skipped ? `，跳过 ${skipped} 个` : ''}。`
}

async function copyAddress(socks) {
  const address = socks ? state.status?.socksAddress : state.status?.proxyAddress
  if (!address) return
  try {
    await navigator.clipboard.writeText(address)
  } catch {
    const field = document.createElement('textarea')
    field.className = 'sr-only'
    field.value = address
    field.readOnly = true
    document.body.append(field)
    const focus = document.activeElement
    field.select()
    let copied = false
    try {
      copied = document.execCommand('copy')
    } catch {
      // Manual copying remains available when clipboard access is restricted.
    } finally {
      field.remove()
      focus?.focus()
    }
    if (!copied) { notice('请长按或选中页面上的代理地址手动复制。', true); return }
  }
  notice(`已复制 ${socks ? 'SOCKS5' : 'HTTP'} 代理地址。`)
}

async function openLogs() {
  return perform(async () => {
    const {lines} = await request('logs')
    const details = (Array.isArray(lines) ? lines : []).slice(-100).map(line => escape(line)).join('\n')
    openDialog('独立内核运行日志', '<pre class="logs" tabindex="0">' + (details || '暂无运行日志。') + '</pre>')
  }, {progress:'正在读取运行日志…', refresh:false})
}

function submitDialog(form) {
  if (!modal) return
  const data = Object.fromEntries(new FormData(form))
  const progress = '正在保存…'
  if (modal.kind === 'node') {
    const {id, protocol, baseline} = modal
    const fields = Object.fromEntries(Object.entries(data).filter(([name, value]) =>
      id ? baseline[name] !== value && (!writeOnly.has(name) || value !== '') : value !== ''))
    if (!id) fields.protocol = protocol
    for (const key of ['port', 'alterId']) {
      if (key in fields && fields[key] !== '') fields[key] = Number(fields[key])
      if (fields[key] === '') delete fields[key]
    }
    if (id && Object.keys(fields).length === 0) { dialog.close(); notice('节点没有更改。'); return }
    const task = () => id ? patch(nodePath(id), {fields}) : post('nodes/import', {mode:'manual', fields})
    perform(task, {progress, success: id ? '已保存节点。' : importMessage, dialogAction:true})
  } else if (modal.kind === 'import') {
    const {mode} = modal
    perform(() => post('nodes/import', {mode, text:data.text.trim()}), {progress:'正在导入节点…', success:importMessage, dialogAction:true})
  } else if (modal.kind === 'subscription') {
    perform(() => post('subscriptions', {name:data.name.trim(), url:data.url.trim()}), {
      progress:'正在拉取订阅并导入节点…',
      success:'已添加订阅并导入节点。',
      dialogAction:true,
    })
  } else if (modal.kind === 'confirm') {
    const {task, options} = modal
    perform(task, {...options, dialogAction:true})
  }
}

document.addEventListener('submit', event => {
  const form = event.target
  if (form.id !== 'dialog-form' && form.id !== 'routing-form') return
  event.preventDefault()
  if (state.busy) return
  if (form.id === 'dialog-form') submitDialog(form)
  else {
    const payload = routingPayload(form)
    perform(() => patch('routing', payload), {
      progress:'正在应用分流设置…', success:'已保存分流设置。', routingAction:true,
    })
  }
})

document.addEventListener('change', event => {
  const target = event.target
  if (target.id === 'only-available') {
    state.filter.available = target.checked
    render()
  } else if (target.id === 'source-filter') {
    state.filter.source = target.value
    render()
  } else if (target.id === 'probe-target') {
    if (!state.probeTargets.some(option => option.id === target.value)) return
    state.probeTarget = target.value
    try { localStorage.setItem(probePreference, state.probeTarget) } catch { /* Keep the current selection for this visit. */ }
    render()
  } else if (target.id === 'routing-mode') {
    byId('domain-fields').hidden = target.value !== 'domains'
    byId('routing-mode-hint').textContent = routingDescription(target.value)
  } else if (target.id === 'socks-enabled') {
    const field = byId('socks-field')
    const input = field.querySelector('input')
    field.hidden = !target.checked
    input.required = target.checked
    if (target.checked && !input.value) input.value = String(state.routing.socksPort || 10821)
  } else if (dialog.open && target.form?.id === 'dialog-form') {
    updateNodeFields(target.form, target)
  }
})

document.addEventListener('click', event => {
  const tab = event.target.closest('[data-tab]')
  if (tab) { selectTab(tab.dataset.tab); return }
  const trigger = event.target.closest('[data-action]')
  if (!trigger || trigger.disabled) return
  const {action, id} = trigger.dataset
  if (action === 'go-sources') { selectTab('sources', {focus:true}); return }
  if (action === 'reset-filter') {
    state.filter = {available:false, source:''}
    render()
    byId('only-available')?.focus()
    return
  }
  if (action === 'copy-proxy' || action === 'copy-socks') { copyAddress(action === 'copy-socks'); return }
  if (state.busy) return
  const node = state.nodes.find(item => item.id === id)
  const subscription = state.subscriptions.find(item => item.id === id)
  switch (action) {
    case 'retry': initialize(); break
    case 'close-dialog': dialog.close(); break
    case 'logs': openLogs(); break
    case 'new-node': openNode(); break
    case 'edit-node': if (node) openNode(node); break
    case 'import-uri':
    case 'import-json': {
      const uri = action === 'import-uri'
      const mode = uri ? 'uri' : 'xray-json'
      openDialog(uri ? '粘贴分享链接' : '导入 Xray 节点', importView(mode), {
        submit:'导入节点', context:{kind:'import', mode},
      })
      break
    }
    case 'new-sub':
      openDialog('添加订阅', subForm(), {submit:'添加并刷新', context:{kind:'subscription'}})
      break
    case 'refresh-sub':
      if (subscription) perform(() => post(subPath(id) + '/refresh'), {
        progress:'正在刷新订阅…',
        success:() => {
          const {retainedCount} = state.subscriptions.find(item => item.id === id) || {}
          return retainedCount ? '已刷新。仍在使用的节点已保留。' : '已刷新订阅。'
        },
      })
      break
    case 'delete-sub':
      if (subscription) confirm('删除订阅', `确认删除「${subscription.name}」及其节点？正在使用的节点会保留。`, {
        task:() => remove(subPath(id)), options:{success:'已删除订阅。'},
      }, {danger:true, submit:'删除订阅'})
      break
    case 'delete-node':
      if (node) confirm('删除节点', `确认删除「${node.name}」？`, {
        task:() => remove(nodePath(id)), options:{success:'已删除节点。'},
      }, {danger:true, submit:'删除节点'})
      break
    case 'activate':
      if (node) confirm('切换使用节点', `即将选用「${node.name}」。切换时，经此入口的连接可能短暂断开。`, {
        task:() => post(nodePath(id) + '/activate'), options:{progress:'正在校验并切换节点…', success:'已切换节点。'},
      }, {submit:'切换使用'})
      break
    case 'rollback':
      confirm('切回上一节点', `即将切回「${state.status.previousNodeName || '上一节点'}」。经此入口的连接可能短暂断开。`, {
        task:() => post('nodes/rollback'), options:{progress:'正在切回上一节点…', success:'已切回上一节点。'},
      }, {submit:'切回'})
      break
    case 'restart':
      confirm('重启独立内核', '本代理上的连接会短暂中断。', {
        task:() => post('xray/restart'), options:{progress:'正在重启内核…', success:'已重启内核。'},
      }, {submit:'重启内核'})
      break
    case 'probe-active': {
      const target = state.probeTargets.find(item => item.id === state.probeTarget)
      perform(() => post('proxy/test-active', {target:target.id}), {
        progress:`正在从当前入口访问 ${target.label}…`, success:data => resultMessage(data.result, target),
      })
      break
    }
    case 'probe-node': {
      const target = state.probeTargets.find(item => item.id === state.probeTarget)
      if (node) perform(() => post('nodes/probe', {ids:[id], target:target.id}), {
        progress:`正在测试节点能否访问 ${target.label}…`, success:data => resultMessage(data.results?.[0], target),
      })
      break
    }
    case 'probe-all': {
      const target = state.probeTargets.find(item => item.id === state.probeTarget)
      perform(() => post('nodes/probe', {ids:[], target:target.id}), {
        progress:`正在测试全部节点访问 ${target.label}，现有连接继续运行…`,
        success:({results}) => `已测 ${results.length} 个节点，${results.filter(result => result.status === 'ok').length} 个可访问 ${target.label}。`,
      })
      break
    }
  }
})

initialize()
