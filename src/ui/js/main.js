import {request, nodePath, subPath} from './api.js'
import {
  brandView, button, canMeasureNodes, cardsView, connectCommand, describeProbe, describeProbeRoute, dialogView,
  empty, escape, filteredLogs, guardSummary, guardView, importView, manualView, modeView, navView,
  nodeFields, nodesView, overviewTraffic, overviewView, proxyIsEnabled, proxyIsOnline, routingModes, routingView, sidebarTraffic,
  subForm, subscriptionsView, supportsAi, topTools, views,
} from './views.js'

const byId = id => document.getElementById(id)
const dialog = byId('dialog')
const view = byId('view')
const main = byId('content')
const writeOnly = new Set(['address', 'password', 'uuid', 'publicKey', 'shortId'])
const themePreference = 'nas-xray-proxy-theme'
const probePreference = 'nas-xray-proxy-test-target'
const entrancePreference = 'nas-xray-proxy-entrance-target'
const protocolName = protocol => protocol === 'shadowsocks' ? 'ss' : protocol
const defaultTargets = [{id:'cloudflare',label:'Cloudflare'},{id:'github',label:'GitHub'},{id:'openai',label:'OpenAI'}]
const renderers = {overview:overviewView,nodes:nodesView,routing:routingView,subscriptions:subscriptionsView,guard:guardView}

function preference(key) {
  try { return localStorage.getItem(key) } catch { return null }
}
function remember(key,value) {
  try { localStorage.setItem(key,value) } catch { /* The preference still applies for this visit. */ }
}
function hashView() {
  const hash = location.hash.slice(1)
  if (hash === 'subs' || hash === 'sources') return 'subscriptions'
  if (hash === 'logs') return 'guard'
  return Object.hasOwn(views,hash) ? hash : 'overview'
}

const state = {
  page:hashView(),
  theme:preference(themePreference) === 'light' ? 'light' : 'dark',
  status:null,
  routing:null,
  routingDraft:null,
  routingExpanded:false,
  nodes:[],
  subscriptions:[],
  traffic:null,
  guard:null,
  guardDraft:null,
  logLines:[],
  logQuery:'',
  probeTargets:defaultTargets,
  probeTarget:preference(probePreference),
  entryTarget:preference(entrancePreference) ?? preference(probePreference),
  nodeMethod:'latency',
  nodeQuery:'',
  nodeStatus:'all',
  nodeSort:'latency',
  ruleInput:'',
  ruleResult:null,
  busy:false,
  error:'',
}

let modal = null
let openingFocus
let noticeTimer
let locked = []
let trafficPending = false
let observabilityPending = false
let lastGuardFetch = 0
document.documentElement.dataset.theme = state.theme

function announce(message) { byId('announcement').textContent = message }
function notice(message, error = false, persistent = false) {
  const element = byId('notice')
  element.textContent = message || ''
  element.classList.toggle('error',error)
  element.hidden = !message
  clearTimeout(noticeTimer)
  if (message && !error && !persistent) noticeTimer = setTimeout(()=> { element.hidden = true },5500)
}
function errorMessage(error) {
  if (error instanceof TypeError) return '暂时无法连接管理服务，请稍后重试。'
  return String(error?.message || '')
    .replace(/(?:https?|ss|vmess|vless|trojan):\/\/\S+/gi,'（链接已隐藏）')
    .replace(/\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/gi,'（标识已隐藏）')
    .replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,220) || '操作未完成，请重试。'
}

function focusKey(element) {
  if (!element) return null
  if (element.id) return {id:element.id}
  if (element.dataset.action) return {action:element.dataset.action,item:element.dataset.id,root:element.closest('[id]')?.id}
  if (element.dataset.nav) return {nav:element.dataset.nav,root:element.closest('nav')?.id}
  if (element.name) return {name:element.name,root:element.form?.id}
  return null
}

function restoreFocus(key) {
  if (!key) return
  const scope = byId(key.root) || document
  let target
  if (key.id) target = byId(key.id)
  else if (key.action) target = [...scope.querySelectorAll('[data-action]')].find(el=>el.dataset.action===key.action&&el.dataset.id===key.item)
  else if (key.nav) target = [...scope.querySelectorAll('[data-nav]')].find(el=>el.dataset.nav===key.nav)
  else if (key.name) target = [...scope.querySelectorAll('[name]')].find(el=>el.name===key.name)
  if (target && !target.disabled && target.getClientRects().length) target.focus({preventScroll:true})
}

function renderChrome() {
  byId('brand').innerHTML = brandView(state.status)
  byId('desktop-nav').innerHTML = navView(state.page,state.nodes.length)
  byId('mobile-nav').innerHTML = navView(state.page,state.nodes.length,true)
  byId('page-title').textContent = views[state.page][0]
  const mode = byId('top-modes')
  mode.hidden = !state.routing
  mode.innerHTML = state.routing ? modeView(state.routing.mode) : ''
  byId('top-tools').innerHTML = topTools(state.status,state.theme)
}

function render() {
  const focus = dialog.open ? null : focusKey(document.activeElement)
  renderChrome()
  if (!state.status) {
    view.innerHTML = state.error
      ? `<section class="card">${empty('activity','暂时无法读取代理状态',state.error,button('重新读取','retry',{kind:'brand'}))}</section>`
      : '<section class="card empty"><p class="busy" role="status">正在读取代理状态…</p></section>'
  } else view.innerHTML = renderers[state.page](state)
  byId('sidebar-traffic').innerHTML = sidebarTraffic(state.traffic,state.status)
  restoreFocus(focus)
  syncBusyControls()
}

function navigate(page, {hash = true} = {}) {
  if (!Object.hasOwn(views,page) || state.page === page) return
  state.page = page
  if (hash) history.replaceState(null,'','#'+page)
  render()
  main.scrollTop = 0
  if (page === 'guard' && state.status) void refreshGuard()
}
window.addEventListener('hashchange',()=>navigate(hashView(),{hash:false}))

async function loadData() {
  const [status,list,subs,configuration] = await Promise.all([
    request('status'),request('nodes'),request('subscriptions'),request('routing'),
  ])
  applyStatus(status)
  state.nodes = list.nodes
  state.subscriptions = subs.subscriptions
  state.routing = configuration.routing
  state.probeTargets = status.probeTargets?.length ? status.probeTargets : defaultTargets
  const supportedTarget = id => state.probeTargets.some(item=>item.id===id)
  const preset = state.routing.mode === 'domains' && ['openai','github'].find(id=>state.routing.groups?.includes(id))
  const defaultTarget = [preset,'cloudflare',state.probeTargets[0].id].find(supportedTarget)
  if (!supportedTarget(state.probeTarget)) state.probeTarget=defaultTarget
  if (!supportedTarget(state.entryTarget)) state.entryTarget=defaultTarget
}

function applyStatus(status) {
  state.status = status
  state.guard = status.guard ?? state.guard
  if (!proxyIsOnline(status)) state.traffic = null
}

function trafficData(data) {
  return {
    available:data.available ?? data.supported,
    uptimeSec:data.uptimeSec,
    rates:data.rates || {uplink:data.upBps,downlink:data.downBps},
    totals:data.totals || {uplink:data.totalUpBytes,downlink:data.totalDownBytes},
    samples:data.samples || data.series?.map(point=>({at:point.ts,uplink:point.upBps,downlink:point.downBps})),
  }
}
async function refreshTraffic() {
  if (document.hidden || trafficPending || !proxyIsOnline(state.status)) return
  trafficPending = true
  const snapshot = state.status
  let traffic = null
  try { traffic = trafficData(await request('traffic')) }
  catch { /* Leave the fallback in place when sampling is unavailable. */ }
  finally { trafficPending = false }
  if (state.status !== snapshot) return
  state.traffic = traffic
  byId('sidebar-traffic').innerHTML = sidebarTraffic(state.traffic,state.status)
  const card = byId('overview-traffic')
  if (card) card.innerHTML = overviewTraffic(state.traffic,state.status)
}

function renderLogs() {
  const terminal = byId('log-term')
  if (!terminal) return
  const nearEnd = terminal.scrollHeight - terminal.scrollTop - terminal.clientHeight < 10
  const next = filteredLogs(state) || '暂无匹配记录。'
  if (terminal.textContent === next) return
  terminal.textContent = next
  if (nearEnd) terminal.scrollTop = terminal.scrollHeight
}

async function readGuard() {
  const data = await request('guard')
  state.guard = data.guard ?? data
}
async function readLogs() {
  const data = await request('logs')
  state.logLines = (Array.isArray(data.lines) ? data.lines : []).filter(line=>typeof line==='string').slice(-100)
}
async function refreshGuard() {
  if (document.hidden || observabilityPending || state.busy || !state.status) return
  observabilityPending = true
  lastGuardFetch = Date.now()
  const initial = !state.guard
  try {
    await Promise.all([readGuard(),readLogs()])
    if (state.page !== 'guard') return
    if (initial && !state.guardDraft) render()
    else {
      byId('guard-summary').innerHTML = guardSummary(state.guard)
      renderLogs()
    }
  } catch { /* A later manual refresh can retry. */ }
  finally { observabilityPending = false }
}

async function initialize() {
  state.error = ''
  render()
  try {
    await loadData()
  } catch (error) { state.error = errorMessage(error) }
  render()
  if (state.status) {
    void refreshTraffic()
    if (state.page === 'guard') void refreshGuard()
  }
}
setInterval(()=>{
  if (document.hidden) return
  void refreshTraffic()
  if (state.page === 'guard' && Date.now() - lastGuardFetch >= 5000) void refreshGuard()
},2000)
document.addEventListener('visibilitychange',()=>{
  if (!document.hidden) {
    void refreshTraffic()
    if (state.page === 'guard') void refreshGuard()
  }
})

function syncBusyControls() {
  if (!state.busy) return
  const controls = document.querySelectorAll('[data-action]:not([data-action^="copy-"]):not([data-action="theme"]):not([data-action="filter-nodes"]):not([data-action="reset-nodes"]):not([data-action^="go-"]), [data-busy-lock], :is(#routing-form,#ai-form,#guard-form,#rule-form) :is(input,select,textarea)')
  const fields = dialog.open ? dialog.querySelectorAll('input,select,textarea,button') : []
  for (const element of [...controls,...fields]) {
    if (!element.disabled) {
      element.disabled = true
      locked.push(element)
    }
  }
}

function setBusy(message) {
  state.busy = Boolean(message)
  if (state.busy) syncBusyControls()
  else {
    for (const element of locked) element.disabled=false
    locked = []
  }
  const inside = byId('dialog-busy')
  if (inside) {
    inside.textContent = message
    inside.hidden = !message
  } else if (message) notice(message,false,true)
  if (message) announce(message)
}

const post = (path,body={}) => request(path,{method:'POST',body})
const patch = (path,body) => request(path,{method:'PATCH',body})
const remove = (path,body) => request(path,{method:'DELETE',body})

async function perform(task, {progress = '正在处理…',success,reload = true,close = false,errorId,refresh,finish} = {}) {
  if (state.busy) return false
  const focus = close ? openingFocus : focusKey(document.activeElement)
  const fieldError = close ? 'dialog-error' : errorId
  if (byId(fieldError)) byId(fieldError).hidden = true
  let complete = false
  setBusy(progress)
  try {
    const result = await task()
    complete = true
    if (reload) await loadData()
    if (refresh) await refresh()
    if (finish) finish(result)
    if (close) dialog.close()
    setBusy('')
    render()
    restoreFocus(focus)
    notice(typeof success === 'function' ? success(result) : success)
    return true
  } catch (error) {
    setBusy('')
    const message = complete ? '操作已提交，暂时无法刷新状态。' : errorMessage(error)
    if (complete && close) dialog.close()
    if (!complete && byId(fieldError)) {
      byId(fieldError).textContent = message
      byId(fieldError).hidden = false
      notice('')
    } else notice(message,true)
    return false
  }
}

function openDialog(title, body, options={}) {
  openingFocus=focusKey(document.activeElement)
  modal=options.context || null
  dialog.innerHTML=dialogView(title,body,options)
  dialog.showModal()
  const focus=dialog.querySelector('input:not(:disabled), textarea, select:not(:disabled)') || byId('dialog-title')
  if (focus?.tagName==='H2') focus.setAttribute('tabindex','-1')
  focus?.focus()
}
dialog.addEventListener('cancel',event=>{ if (state.busy) event.preventDefault() })
dialog.addEventListener('close',()=>{
  if (dialog.open) return
  modal=null
  dialog.replaceChildren()
})

function openNode(node) {
  const edit=Boolean(node)
  const protocol=protocolName(node?.fields?.protocol || node?.protocol || 'ss')
  const initial={...node?.fields,name:node?.name || ''}
  for (const name of writeOnly) delete initial[name]
  if (initial.port == null && node?.port != null) initial.port=node.port
  const context={kind:'node',id:node?.id,protocol,baseline:null}
  openDialog(edit ? '编辑代理节点' : '新增代理节点',manualView(protocol,initial,edit),{submit:edit?'保存节点':'添加节点',context})
  context.baseline=Object.fromEntries(new FormData(byId('dialog-form')))
}

function updateNodeFields(form,target) {
  if (modal?.kind!=='node' || !['protocol','transport','security'].includes(target.name)) return
  const values=Object.fromEntries(new FormData(form))
  const changeProtocol=target.name==='protocol'
  if (changeProtocol) {
    modal.protocol=target.value
    for (const name of Object.keys(values)) {
      if (!['name','address','port'].includes(name)) delete values[name]
    }
  }
  const container=byId('protocol-fields')
  container.innerHTML=nodeFields(modal.protocol,values,!!modal.id)
  for (const password of container.querySelectorAll('input[type="password"]')) password.value=values[password.name] || ''
  if (!changeProtocol) form.elements.namedItem(target.name)?.focus()
}

function confirm(title,message,task,{submit='确认',danger=false,content='',...options}={}) {
  openDialog(title,`<p>${escape(message)}</p>${content}`,{submit,danger,context:{kind:'confirm',task,options}})
}

function importMessage(result) {
  const added=Number(result?.added)||0
  const skipped=Number(result?.skipped)||0
  return `已导入 ${added} 个节点${skipped ? `，跳过 ${skipped} 个` : ''}。`
}

async function copyText(value,label) {
  if (!value) { notice('当前没有可复制的内容。',true); return }
  try { await navigator.clipboard.writeText(value) }
  catch {
    const field=document.createElement('textarea')
    field.className='sr-only'
    field.value=value
    field.readOnly=true
    document.body.append(field)
    const focus=document.activeElement
    field.select()
    let copied=false
    try { copied=document.execCommand('copy') } catch { /* Selection remains available in the UI. */ }
    finally { field.remove(); focus?.focus() }
    if (!copied) { notice('请在页面上选中内容手动复制。',true); return }
  }
  notice('已复制'+label+'。')
}

function submitDialog(form) {
  if (!modal) return
  const data=Object.fromEntries(new FormData(form))
  if (modal.kind==='node') {
    const {id,protocol,baseline}=modal
    const fields=Object.fromEntries(Object.entries(data).filter(([name,value])=>
      id ? baseline[name]!==value && (!writeOnly.has(name)||value!=='') : value!==''))
    if (!id) fields.protocol=protocol
    for (const name of ['port','alterId']) if (name in fields) {
      if (fields[name]==='') delete fields[name]
      else fields[name]=Number(fields[name])
    }
    if (id && Object.keys(fields).length===0) { dialog.close(); notice('节点没有更改。'); return }
    const task=()=>id ? patch(nodePath(id),{fields}) : post('nodes/import',{mode:'manual',fields})
    perform(task,{progress:'正在保存节点…',success:id?'已保存节点。':importMessage,close:true})
  } else if (modal.kind==='import') {
    perform(()=>post('nodes/import',{mode:'auto',text:data.text.trim()}),{progress:'正在导入节点…',success:importMessage,close:true})
  } else if (modal.kind==='subscription') {
    perform(()=>post('subscriptions',{name:data.name.trim(),url:data.url.trim()}),{
      progress:'正在拉取订阅…',success:result=>'已添加订阅。'+importMessage(result),close:true,
    })
  } else if (modal.kind==='confirm') {
    const {task,options}=modal
    perform(()=>task(data),{...options,close:true})
  }
}

function routingFormValues(form) {
  const data=new FormData(form)
  const values={proxyPort:data.get('proxyPort'),socksPort:data.get('socksPort'),socksEnabled:data.has('socksEnabled')}
  if (data.has('domains')) Object.assign(values,{groups:data.getAll('groups'),domains:data.get('domains'),unmatched:data.get('unmatched')})
  return values
}
function routingPayload(form) {
  const values=routingFormValues(form)
  return {
    ...values,proxyPort:Number(values.proxyPort),socksPort:Number(values.socksPort)||state.routing.socksPort||10821,
    ...('domains' in values && {domains:[...new Set(values.domains.split(/[\n,，]/).map(domain=>domain.trim()).filter(Boolean))]}),
  }
}
function aiPayload(form) {
  const data=new FormData(form)
  return {aiPolicyEnabled:data.has('aiPolicyEnabled'),aiNodeId:data.get('aiNodeId')||null,aiGroups:data.getAll('aiGroups')}
}
function guardPayload(form) {
  const data=new FormData(form)
  return {enabled:data.has('enabled'),intervalSec:Number(data.get('intervalSec')),failureThreshold:Number(data.get('failureThreshold')),target:data.get('target')}
}
function mergeRoutingDraft(values) {
  state.routingDraft={...state.routingDraft,...values}
}
function dropDraft(keys) {
  for (const key of keys) delete state.routingDraft?.[key]
  if (state.routingDraft && !Object.keys(state.routingDraft).length) state.routingDraft=null
  state.ruleResult=null
}

document.addEventListener('submit',event=>{
  const form=event.target
  if (!['dialog-form','routing-form','ai-form','guard-form','rule-form'].includes(form.id)) return
  event.preventDefault()
  if (state.busy) return
  if (form.id==='dialog-form') submitDialog(form)
  if (form.id==='routing-form') {
    const data=routingPayload(form)
    perform(()=>patch('routing',data),{progress:'正在应用入口设置…',success:'已保存端口与域名。',errorId:'routing-error',finish:()=>dropDraft(Object.keys(data))})
  }
  if (form.id==='ai-form') {
    const data=aiPayload(form)
    perform(()=>patch('routing',data),{progress:'正在应用 AI 策略…',success:'已保存 AI 策略。',errorId:'ai-error',finish:()=>dropDraft(Object.keys(data))})
  }
  if (form.id==='guard-form') {
    const data=guardPayload(form)
    perform(()=>patch('guard',data),{progress:'正在更新守护设置…',success:'已保存守护设置。',errorId:'guard-error',reload:false,refresh:readGuard,finish:()=>{state.guardDraft=null}})
  }
  if (form.id==='rule-form') {
    state.ruleInput=new FormData(form).get('host').trim()
    state.ruleResult=null
    byId('rule-result')?.remove()
    const host=state.ruleInput
    perform(()=>post('routing/test',{host}),{reload:false,errorId:'rule-error',progress:'正在检测分流规则…',finish:result=>{
      state.ruleResult=result
      state.ruleInput=result.host
    }})
  }
})

document.addEventListener('input',event=>{
  const target=event.target
  if (target.id==='node-search') {
    state.nodeQuery=target.value
    byId('node-grid').innerHTML=cardsView(state)
    syncBusyControls()
  }
  if (target.id==='log-search') {
    state.logQuery=target.value
    renderLogs()
  }
  if (target.id==='rule-host') state.ruleInput=target.value
  if (target.form?.id==='routing-form') mergeRoutingDraft(routingFormValues(target.form))
  if (target.form?.id==='ai-form') mergeRoutingDraft(aiPayload(target.form))
  if (target.form?.id==='guard-form') state.guardDraft=guardPayload(target.form)
})

document.addEventListener('toggle',event=>{
  if (event.target.matches('details.settings-details')) state.routingExpanded=event.target.open
},true)
document.addEventListener('change',async event=>{
  const target=event.target
  if (target.hasAttribute('data-probe-target')) {
    if (!state.probeTargets.some(option=>option.id===target.value)) return
    if (target.dataset.probeTarget==='entrance') {
      state.entryTarget=target.value
      remember(entrancePreference,target.value)
    } else {
      state.probeTarget=target.value
      remember(probePreference,target.value)
    }
    render()
  } else if (target.id==='node-sort') {
    state.nodeSort=target.value
    byId('node-grid').innerHTML=cardsView(state)
    syncBusyControls()
  } else if (target.id==='socks-enabled') {
    const field=byId('socks-field')
    field.hidden=!target.checked
    const input=field.querySelector('input')
    input.required=target.checked
    if (target.checked && !input.value) input.value=String(state.routing.socksPort || 10821)
    mergeRoutingDraft(routingFormValues(target.form))
  } else if (target.hasAttribute('data-sub-frequency')) {
    const ok=await perform(()=>patch(subPath(target.dataset.id),{autoRefreshHours:Number(target.value)}),{progress:'正在保存自动更新周期…',success:'已保存自动更新周期。'})
    if (!ok) render()
  } else if (target.form?.id==='dialog-form') updateNodeFields(target.form,target)
})

function probeMessage(result,target) {
  const {text}=describeProbe(result)
  const detail=[result?.statusCode && 'HTTP '+result.statusCode,describeProbeRoute(result?.route)].filter(Boolean)
  return `${target.label} 实测 · ${[text,...detail].join(' · ')}`
}
function measureCandidates(action,id,target,method) {
  const ids=action==='probe-all' ? [] : [id]
  if (method==='latency') return perform(()=>post('nodes/latency',{ids}),{
    progress:'正在测量 NAS 到节点服务器的 TCP 延迟…',
    success:({results})=>ids.length ? `节点 TCP 延迟 · ${describeProbe(results[0]).text}`
      : `已测 ${results.length} 个节点，${results.filter(result=>result.status==='ok').length} 个 TCP 可达。`,
  })
  return perform(()=>post('nodes/probe',{ids,target:target.id}),{
    progress:`正在测试节点到 ${target.label} 的连通性…`,
    success:({results})=>ids.length ? probeMessage(results[0],target)
      : `已测 ${results.length} 个节点，${results.filter(result=>result.status==='ok').length} 个可访问 ${target.label}。`,
  })
}

async function refreshSubscriptions() {
  let updated=0
  let failed=0
  for (const item of state.subscriptions) {
    try { await post(subPath(item.id)+'/refresh'); updated++ } catch { failed++ }
  }
  return {updated,failed}
}

document.addEventListener('click',event=>{
  const nav=event.target.closest('[data-nav]')
  if (nav) { navigate(nav.dataset.nav); return }
  const trigger=event.target.closest('[data-action]')
  if (!trigger || trigger.disabled) return
  const {action,id}=trigger.dataset
  if (action==='theme') {
    state.theme=state.theme==='dark'?'light':'dark'
    document.documentElement.dataset.theme=state.theme
    remember(themePreference,state.theme)
    render()
    return
  }
  if (action.startsWith('copy-')) {
    const kind=action.slice(5)
    if (kind !== 'logs' && !proxyIsOnline(state.status)) return
    const labels={http:' HTTP 代理地址',socks:' SOCKS5 代理地址',env:'环境变量',curl:' curl 命令',logs:'日志'}
    void copyText(kind==='logs'?filteredLogs(state):connectCommand(state.status,kind),labels[kind])
    return
  }
  if (action==='go-nodes' || action==='go-routing' || action==='go-subscriptions') { navigate(action.slice(3)); return }
  if (action==='filter-nodes' || action==='reset-nodes') {
    state.nodeStatus=action==='filter-nodes'?id:'all'
    if (action==='reset-nodes') state.nodeQuery=''
    render()
    return
  }
  if (state.busy) return
  const node=state.nodes.find(item=>item.id===id)
  const subscription=state.subscriptions.find(item=>item.id===id)
  const target=state.probeTargets.find(item=>item.id===state.probeTarget)
  switch (action) {
    case 'retry': void initialize(); break
    case 'close-dialog': dialog.close(); break
    case 'toggle-proxy': {
      const enabled = !proxyIsEnabled(state.status)
      void perform(()=>patch('proxy',{enabled}),{
        reload:false,
        progress:enabled ? '正在开启代理…' : '正在关闭代理…',
        success:result=>!enabled ? '代理已关闭，节点和分流设置已保留。'
          : proxyIsOnline(result) ? '代理已开启。' : '代理已开启，内核暂不可用。',
        finish:result=>{
          applyStatus(result)
          state.routing = result.routing ?? state.routing
          void refreshTraffic()
        },
      })
      break
    }
    case 'set-mode':
      if (id!==state.routing.mode) perform(()=>post('routing/mode',{mode:id,target:state.entryTarget}),{
        progress:'正在应用出站模式…',success:'出站模式已切换为「'+routingModes[id][1]+'」。',
        finish:()=>{state.ruleResult=null},
      })
      break
    case 'activate':
      if (node) perform(()=>post(nodePath(id)+'/activate'),{progress:'正在切换主出口…',success:'已切换主出口。',finish:()=>{state.ruleResult=null}})
      break
    case 'set-ai':
      if (node && supportsAi(state.routing.mode)) perform(()=>patch('routing',{aiPolicyEnabled:true,aiNodeId:id}),{
        progress:'正在设置 AI 专用出口…',success:'已设为 AI 专用出口。',finish:()=>dropDraft(['aiPolicyEnabled','aiNodeId']),
      })
      break
    case 'toggle-ai':
      perform(()=>patch('routing',{aiPolicyEnabled:!state.routing.aiPolicyEnabled}),{
        progress:'正在应用 AI 策略…',success:'已更新 AI 策略。',finish:()=>dropDraft(['aiPolicyEnabled']),
      })
      break
    case 'set-node-method':
      if (id==='latency' || id==='site') {
        state.nodeMethod=id
        state.nodeStatus='all'
        render()
      }
      break
    case 'probe-active': {
      const entranceTarget=state.probeTargets.find(item=>item.id===state.entryTarget)
      if (proxyIsOnline(state.status)) perform(()=>post('proxy/test-active',{target:entranceTarget.id}),{
        progress:`正在测试当前入口 · ${entranceTarget.label}…`,
        success:result=>probeMessage(result.result,entranceTarget),
      })
      break
    }
    case 'probe-node':
    case 'probe-all':
      if (canMeasureNodes(state.status,state.nodeMethod) && (action!=='probe-node' || node)) {
        void measureCandidates(action,id,target,state.nodeMethod)
      }
      break
    case 'pick-fastest': {
      const method=state.page==='nodes' ? state.nodeMethod : 'latency'
      if (!canMeasureNodes(state.status,method)) break
      const body={method,probeFirst:true,...(method==='site' && {target:target.id})}
      perform(()=>post('nodes/activate-fastest',body),{
        progress:method==='site' ? `正在选择访问 ${target.label} 最快的节点…` : '正在选择 TCP 延迟最低的可达节点…',
        success:method==='site' ? `已选用访问 ${target.label} 最快的节点。` : '已按 TCP 延迟选用最快节点。',
        finish:()=>{state.ruleResult=null},
      })
      break
    }
    case 'prune':
      if (state.nodeMethod!=='site') break
      confirm('清理不可达节点',`将移除近期测试 ${target.label} 时失败或受限的节点。主出口和 AI 专用节点会保留。`,
        ()=>post('nodes/prune-dead',{target:target.id}),{
          submit:'清理节点',danger:true,progress:'正在清理节点…',
          success:result=>`已移除 ${result.removedCount ?? (Array.isArray(result.removed)?result.removed.length:Number(result.removed)||0)} 个节点。`,
        })
      break
    case 'new-node': openNode(); break
    case 'edit-node': if (node) openNode(node); break
    case 'delete-node':
      if (node) confirm('删除节点',`确认删除「${node.name}」？`,()=>remove(nodePath(id)),{submit:'删除节点',danger:true,success:'已删除节点。'})
      break
    case 'import-quick': openDialog('批量导入节点',importView(),{submit:'导入节点',context:{kind:'import'}}); break
    case 'new-sub': openDialog('添加订阅',subForm(),{submit:'添加并刷新',context:{kind:'subscription'}}); break
    case 'refresh-sub':
      if (subscription) perform(()=>post(subPath(id)+'/refresh'),{progress:'正在刷新订阅…',success:'已刷新订阅。'})
      break
    case 'refresh-all-subs':
      perform(refreshSubscriptions,{progress:'正在刷新全部订阅…',success:({updated,failed})=>`已刷新 ${updated} 条订阅${failed?`，${failed} 条暂未成功`:''}。`})
      break
    case 'delete-sub':
      if (subscription) confirm('删除订阅',`确认删除「${subscription.name}」？`,
        data=>remove(subPath(id),{removeNodes:!data.keepNodes}),{
          content:'<label class="choice"><input type="checkbox" name="keepNodes"> 保留这条订阅的全部节点</label>',
          submit:'删除订阅',danger:true,success:'已删除订阅。',
        })
      break
    case 'rollback':
      confirm('回退上一个节点',`即将切回「${state.status.previousNodeName || '上一节点'}」。${proxyIsOnline(state.status) ? '通过此入口的连接可能短暂断开。' : '代理恢复运行时会使用选定节点。'}`,
        ()=>post('nodes/rollback'),{submit:'切回',progress:'正在回退节点…',success:'已切回上一节点。',finish:()=>{state.ruleResult=null}})
      break
    case 'restart':
      if (!proxyIsEnabled(state.status)) break
      confirm('重启独立 Xray 内核','通过此入口的连接会短暂中断。',()=>post('xray/restart'),{
        submit:'重启内核',progress:'正在重启内核…',success:'独立内核已重启。',
      })
      break
    case 'refresh-logs':
      perform(()=>Promise.all([readGuard(),readLogs()]),{progress:'正在读取日志…',success:'已刷新日志。',reload:false})
      break
  }
})

void initialize()
