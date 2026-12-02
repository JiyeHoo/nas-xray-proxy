import {bytes, chart, duration, rate} from './charts.js'

const iconPaths = {
  overview: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  nodes: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18Z"/>',
  routing: '<circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M9 6h5a4 4 0 0 1 4 4v5"/>',
  subscriptions: '<path d="M21 12a9 9 0 1 1-2.6-6.3"/><path d="M21 3v6h-6"/>',
  guard: '<polyline points="4 17 10 11 4 5"/><path d="M12 19h8"/>',
  activity: '<path d="M2 12h4l3-7 4 14 3-7h6"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  code: '<path d="m9 6-6 6 6 6m6-12 6 6-6 6"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  edit: '<path d="m3 17 11-11 4 4L7 21H3v-4Zm10-10 4 4m0-7 1-1a2 2 0 0 1 3 3l-1 1"/>',
  link: '<path d="M10 13.5a4 4 0 0 0 5.6 0l3.2-3.2a4 4 0 1 0-5.6-5.6l-1.8 1.8m2.6 4a4 4 0 0 0-5.6 0l-3.2 3.2a4 4 0 0 0 5.6 5.6l1.8-1.8"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.4 6M20 4v7h-7"/>',
  spark: '<path d="m13 2-8 12h6l-1 8 9-12h-7l1-8Z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M20 15A8.5 8.5 0 0 1 9 4a8.5 8.5 0 1 0 11 11Z"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/>',
  undo: '<path d="M9 5 4 10l5 5m-5-5h10a5 5 0 1 1 0 10h-2"/>',
}

export const views = {
  overview: ['总览仪表', '总览'],
  nodes: ['代理节点', '节点'],
  routing: ['分流与策略', '分流'],
  subscriptions: ['订阅与导入', '订阅'],
  guard: ['守护与日志', '日志'],
}

export const routingModes = {
  'bypass-cn': ['绕过大陆', '绕过中国大陆', '局域网和中国大陆地址直连，其余请求经所选节点。', '直连 / 主出口'],
  all: ['全局代理', '全局代理', '发送到代理入口的请求全部经所选节点。', '主出口'],
  domains: ['按域名', '按域名分流', '指定域名走代理，其他请求可直连或拒绝。', '按匹配结果'],
  direct: ['全部直连', '全部直连', '发送到代理入口的请求全部从本机直连。', '本机直连'],
}

const groups = {openai: 'OpenAI', anthropic: 'Anthropic（Claude）', gemini: 'Google Gemini', github: 'GitHub'}
const protocolLabels = {ss: 'SS', shadowsocks: 'SS', vless: 'VLESS', vmess: 'VMess', trojan: 'Trojan'}
const checked = value => value ? ' checked' : ''
const option = (value, label, current) => `<option value="${escape(value)}"${String(value) === String(current) ? ' selected' : ''}>${escape(label)}</option>`

export function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character])
}

export function icon(type) {
  return `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${iconPaths[type] || iconPaths.activity}</svg>`
}

export function button(text, action, {kind = '', glyph, id, disabled, label} = {}) {
  return `<button type="button" class="btn ${kind}" data-action="${action}"${id === undefined ? '' : ` data-id="${escape(id)}"`}${disabled ? ' disabled' : ''}${label ? ` aria-label="${escape(label)}" title="${escape(label)}"` : ''}>${glyph ? icon(glyph) : ''}${escape(text)}</button>`
}

function pill(text, tone = 'off') { return `<span class="pill ${tone}">${escape(text)}</span>` }

function gauge(value, tone, size = '') {
  const width = Math.max(0, Math.min(100, Number(value) || 0)).toFixed(1)
  return `<svg class="gauge ${size}" aria-hidden="true" viewBox="0 0 100 5" preserveAspectRatio="none"><rect width="100" height="5" rx="2.5" class="track"/><rect width="${width}" height="5" rx="2.5" class="${tone}"/></svg>`
}

export function navView(current, count, mobile = false) {
  return Object.entries(views).map(([key, [full, compact]]) => `<button type="button" data-nav="${key}" class="${mobile ? 'mob-tab' : 'nav-btn'}${current === key ? ' active' : ''}"${current === key ? ' aria-current="page"' : ''}>
    ${icon(key)}${mobile ? compact : full}${!mobile && key === 'nodes' && count > 0 ? `<span class="nav-count">${count}</span>` : ''}</button>`).join('')
}

export function proxyIsEnabled(status) { return status?.proxyEnabled !== false }
export function proxyIsOnline(status) { return proxyIsEnabled(status) && status?.running === true }
export function canProbeNodes(status) { return proxyIsOnline(status) || status?.proxyEnabled === false }
export function canMeasureNodes(status, method) { return method === 'latency' ? Boolean(status) : canProbeNodes(status) }

export function brandView(status) {
  const version = status?.version ? String(status.version).replace(/^Xray\s+/i,'') : ''
  const online = proxyIsOnline(status)
  const label = !status ? '正在连接' : !proxyIsEnabled(status) ? '代理已关闭' : online ? '内核运行中' : '内核暂不可用'
  return `<div class="brand"><div class="brand-ic">${icon('activity')}</div><div><b>Xray 代理控制台</b>
    <small><span class="dot-live${online ? '' : ' off'}" aria-hidden="true"></span>
    ${label}${version ? ' · ' + escape(version) : ''}</small></div></div>`
}

export function modeView(mode, cards = false) {
  return Object.entries(routingModes).map(([key,[short,title,detail,flow]]) => cards
    ? `<button type="button" class="mode-card${mode === key ? ' active' : ''}" data-action="set-mode" data-id="${key}" aria-pressed="${mode === key}"><b>${title}</b><span>${detail}</span><span class="mode-flow">${icon('arrow')}${flow}</span></button>`
    : `<button type="button" class="mode-btn" data-action="set-mode" data-id="${key}" aria-pressed="${mode === key}">${short}</button>`).join('')
}

export function topTools(status, theme) {
  const enabled = Boolean(status && proxyIsEnabled(status))
  const online = proxyIsOnline(status)
  const label = !status ? '读取代理状态' : enabled ? '代理服务已开启' : '代理服务已关闭'
  const detail = enabled && !online ? '<span class="proxy-power-detail">内核暂不可用</span>' : ''
  return `<button type="button" class="proxy-power${enabled && !online ? ' waiting' : ''}" role="switch" aria-label="代理服务开关"
      aria-checked="${enabled}" aria-describedby="proxy-power-help" data-action="toggle-proxy"${status ? '' : ' disabled'}>
      <span class="proxy-power-text"><strong>${label}</strong>${detail}</span><span class="proxy-power-track" aria-hidden="true"></span>
    </button><span class="sr-only" id="proxy-power-help">${enabled && !online ? '代理服务已开启，内核暂不可用。' : ''}开关控制 NAS 本机代理入口。关闭会断开经过此入口的连接，节点和分流配置会保留。</span>
    ${button('', 'copy-http', {glyph:'copy',kind:'sm icon top-copy', disabled:!online || !httpAddress(status),label:'复制 HTTP 代理地址'})}
    ${button('', 'theme', {glyph:theme === 'dark' ? 'sun' : 'moon',kind:'sm icon',label:theme === 'dark' ? '切换浅色主题' : '切换深色主题'})}
    ${button('', 'restart', {glyph:'refresh',kind:'sm icon top-restart',disabled:!enabled,label:'重启独立 Xray 内核'})}`
}

function httpAddress(status) {
  return /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(status?.proxyAddress || '') ? status.proxyAddress : ''
}
function socksAddress(status) {
  return /^socks5:\/\/127\.0\.0\.1:\d{1,5}$/.test(status?.socksAddress || '') ? status.socksAddress : ''
}
export function connectCommand(status, kind) {
  const http = httpAddress(status)
  const socks = socksAddress(status)
  if (kind === 'http') return http
  if (kind === 'socks') return socks
  if (!http) return ''
  if (kind === 'curl') return `curl -x ${http} -I https://www.cloudflare.com/cdn-cgi/trace`
  return `export HTTP_PROXY=${http} HTTPS_PROXY=${http}${socks ? ' ALL_PROXY=' + socks : ''} NO_PROXY=localhost,127.0.0.1`
}

export function probeFor(node, target) {
  return node?.probes?.[target] ?? (target === 'openai' ? node?.probe : null)
}

export function describeProbe(probe) {
  switch (probe?.status) {
    case 'ok': return {text: Number.isFinite(probe.latencyMs) ? `${probe.latencyMs} ms` : '可达', shade: 'ok', latency: probe.latencyMs}
    case 'blocked': return {text:'受限',shade:'warn'}
    case 'degraded': return {text: probe.statusCode ? `HTTP ${probe.statusCode}` : '响应异常',shade:'warn'}
    case 'error': return {text: /^(?:timeout|timed.out|(?:请求)?超时)$/i.test(probe.reason ?? '') ? '超时' : '不可达',shade:'err'}
    default: return {text:'未测',shade:'off'}
  }
}

export function describeProbeRoute(route) {
  return {
    'selected-node': '经主出口节点',
    'routing-policy': '按当前分流规则',
    'ai-node': '经 AI 专用出口',
    direct: '本机直连',
  }[route] || ''
}

export function targetLabel(model, id = model.probeTarget) {
  return model.probeTargets.find(item => item.id === id)?.label || id
}

const regionPatterns = [
  ['HK', /香港|hong\s*kong|\bHK\b/i], ['JP', /日本|东京|大阪|tokyo|osaka|\bJP\b/i],
  ['SG', /新加坡|狮城|singapore|\bSG\b/i], ['US', /美国|洛杉矶|西雅图|纽约|united states|los angeles|\bUS\b/i],
  ['TW', /台湾|台灣|台北|taiwan|\bTW\b/i], ['KR', /韩国|首尔|korea|seoul|\bKR\b/i],
  ['GB', /英国|伦敦|london|\b(?:GB|UK)\b/i], ['DE', /德国|法兰克福|frankfurt|\bDE\b/i],
]
function regionFor(node) {
  const code = node?.probes?.cloudflare?.region || node?.region
  return /^[A-Z]{2}$/.test(code || '') ? code : regionPatterns.find(([, pattern]) => pattern.test(node?.name || ''))?.[0] || ''
}

export function supportsAi(mode) { return mode === 'bypass-cn' || mode === 'domains' }

export function empty(glyph, title, detail, controls = '') {
  return `<div class="empty"><span class="empty-icon">${icon(glyph)}</span><h3>${escape(title)}</h3><p class="hint">${escape(detail)}</p>
    ${controls ? `<div class="btn-group">${controls}</div>` : ''}</div>`
}

function targetSelector(model, id, entrance = false) {
  const label = entrance ? '入口测试目标' : '目标站点'
  const selected = entrance ? model.entryTarget : model.probeTarget
  return `<label class="target-select">${label} <select class="sel" id="${id}" data-probe-target="${entrance ? 'entrance' : 'site'}" data-busy-lock>${model.probeTargets.map(target => option(target.id,target.label,selected)).join('')}</select></label>`
}

function probeBadge(result, label) {
  const {text,shade} = describeProbe(result)
  return pill(label + ' · ' + text,shade)
}

function endpointView(model) {
  const http = httpAddress(model.status)
  const socks = socksAddress(model.status)
  const online = proxyIsOnline(model.status)
  return `<article class="kpi endpoint"><div class="kpi-top"><span>本机回环入口</span>${online ? pill('容器内','brand') : pill('未监听')}</div>
    <div class="kpi-main mono">${escape(http || '未配置')}${button('', 'copy-http', {glyph:'copy',kind:'sm icon soft',disabled:!online || !http,label:'复制 HTTP 代理地址'})}</div>
    <div class="kpi-sub mono">SOCKS5 · ${escape(socks || '未启用')}${socks ? button('', 'copy-socks', {glyph:'copy',kind:'sm icon ghost',disabled:!online,label:'复制 SOCKS5 代理地址'}) : ''}</div>
    <div class="btn-group">${button('复制环境变量','copy-env',{kind:'sm soft',disabled:!online || !http})}${button('复制 curl 命令','copy-curl',{kind:'sm ghost',disabled:!online || !http})}</div>
  </article>`
}

export function sidebarTraffic(traffic,status) {
  if (status && !proxyIsEnabled(status)) return '<div class="speed-card"><p class="hint">代理已关闭，流量采样已停止。</p></div>'
  const available = traffic?.available
  return `<div class="speed-card"><div class="speed-row mono"><span class="speed-dn">↓ ${rate(traffic?.rates?.downlink)}</span><span class="speed-up">↑ ${rate(traffic?.rates?.uplink)}</span></div>
    ${chart(traffic,true)}<div class="speed-total"><span>本次累计</span><span class="mono">${available ? '↓ ' + bytes(traffic.totals?.downlink) + ' · ↑ ' + bytes(traffic.totals?.uplink) : '—'}</span></div></div>`
}

export function overviewTraffic(traffic, status) {
  if (!proxyIsEnabled(status)) return '<div class="section-head"><h2>实时流量</h2></div><div class="chart-box chart-unavailable"><p class="hint">代理已关闭，流量采样已停止。</p></div>'
  const available = traffic?.available
  return `<div class="section-head"><div><h2>实时流量</h2><p class="hint">最近 60 秒 · 运行 <b class="mono">${duration(traffic?.uptimeSec ?? status.uptimeSec)}</b></p></div>
    <div class="rate-meta mono"><b class="speed-dn">↓ ${rate(traffic?.rates?.downlink)}</b><b class="speed-up">↑ ${rate(traffic?.rates?.uplink)}</b></div></div>
    ${available ? `<div class="chart-box">${chart(traffic)}</div><div class="chart-period mono"><span>60 秒前</span><span>现在</span></div>
      <div class="rate-meta chart-meta small">本次累计 <b class="speed-dn mono">↓ ${bytes(traffic.totals?.downlink)}</b><b class="speed-up mono">↑ ${bytes(traffic.totals?.uplink)}</b></div>`
      : `<div class="chart-box chart-unavailable"><p class="hint">${proxyIsOnline(status) ? '内核未提供实时采样' : '内核暂不可用，等待采样。'}</p></div>`}`
}

function routeTest(model) {
  const {ruleInput, ruleResult} = model
  const labels = {ai:['AI 专用出口','purple'],main:['主出口','brand'],direct:['本机直连','ok'],reject:['拒绝连接','err'],unknown:['由运行时判定','warn']}
  const [label,tone] = labels[ruleResult?.action] || labels.unknown
  return `<section class="card" aria-labelledby="rule-heading">
    <div class="section-head"><div><h2 id="rule-heading">分流命中检测</h2><p class="hint">按已保存的分流规则模拟请求去向。${!proxyIsEnabled(model.status) ? '代理关闭时仍可模拟。' : ''}</p></div></div>
    <form id="rule-form" class="tester-bar"><label for="rule-host" class="sr-only">域名或网址</label>
      <input type="text" id="rule-host" name="host" required maxlength="2048" spellcheck="false" autocomplete="off" placeholder="例如 api.openai.com" value="${escape(ruleInput)}">
      <button type="submit" class="btn brand" data-busy-lock>检测去向</button></form>
    <p id="rule-error" class="form-error tester-result" role="alert" hidden></p>
    ${ruleResult ? `<div id="rule-result" class="tester-result" role="status"><span><code>${escape(ruleResult.host)}</code> · ${escape(ruleResult.rule || ruleResult.matchedRule || '')}</span>
      ${pill([label,ruleResult.nodeName].filter(Boolean).join(' · '),tone)}
      ${ruleResult.note ? `<span class="hint">${escape(ruleResult.note)}</span>` : ''}</div>` : ''}</section>`
}

function entranceTest(model) {
  const {status, routing} = model
  const online = proxyIsOnline(status)
  const exit = status.activeProbes?.[model.entryTarget] ?? (model.entryTarget === 'openai' ? status.activeProbe : null)
  const detected = describeProbe(exit)
  const hint = proxyIsEnabled(status)
    ? `NAS 容器通过本机入口，按当前分流规则访问所选站点。${routing.mode === 'domains' ? '请选择已配置为走节点的站点。' : ''}`
    : '先开启代理服务，再测试当前入口。'
  return `<div class="btn-group">${targetSelector(model,'overview-target',true)}
    ${button('测试当前入口','probe-active',{kind:'sm soft',disabled:!online})}</div>
    <p class="hint">${hint}</p>
    ${online && exit ? `<p class="hint">${escape([targetLabel(model,model.entryTarget),detected.text,exit.statusCode && 'HTTP '+exit.statusCode,describeProbeRoute(exit.route)].filter(Boolean).join(' · '))}</p>` : ''}`
}

function mainOutletView(model) {
  const {status, routing, nodes} = model
  const online = proxyIsOnline(status)
  const canProbe = canMeasureNodes(status,'latency')
  const main = nodes.find(node => node.id === status.activeNodeId)
  const name = status.activeNodeName || main?.name
  const aiReady = supportsAi(routing.mode) && routing.aiPolicyEnabled && routing.aiGroups?.length &&
    nodes.some(node => node.id === routing.aiNodeId)
  const unselected = {
    all: '全局代理需要主节点。选定前，经此入口的请求无法走代理。',
    'bypass-cn': '中国大陆和局域网地址仍可直连。需要走主出口的请求须先选定节点。',
    domains: `匹配主代理规则的请求须先选定节点。未匹配的请求仍按设置${routing.unmatched === 'direct' ? '直连' : '拒绝'}。`,
  }
  if (routing.mode === 'direct') return `<article class="kpi"><div class="kpi-top"><span>默认出站</span>${pill('无需选择节点','ok')}</div>
    <div class="kpi-main">本机直连</div>
    <p class="kpi-sub">全部直连时，经此入口的请求由 NAS 本机直接发出。${name ? `主节点「${escape(name)}」保留，切回代理模式时使用。` : ''}</p>
    ${entranceTest(model)}
  </article>`
  if (!status.activeNodeId) return `<article class="kpi main-pending">
    <div class="kpi-top"><span>默认代理出口</span>${pill('待选择','warn')}</div>
    <div class="kpi-main">还未选择主节点</div>
    <p class="kpi-sub">${proxyIsEnabled(status) ? unselected[routing.mode] : '代理入口已关闭。'}${online && aiReady ? '已配置的 AI 专口仍按规则使用。' : ''}${nodes.length && canProbe ? '可先测速，再点选可用节点。' : ''}</p>
    <div class="btn-group">${nodes.length
      ? button(canProbe ? '去测速选节点' : '去选择节点','go-nodes',{kind:'sm brand',glyph:'arrow'})
      : button('去导入节点','go-subscriptions',{kind:'sm brand',glyph:'arrow'})}</div>
  </article>`
  const location = main?.probes?.cloudflare?.exitIpMasked || main?.lastExitIpMasked
  return `<article class="kpi"><div class="kpi-top"><span>默认代理出口</span>${probeBadge(main?.latency,'NAS → 节点')}</div>
    <div class="kpi-main">${escape(name || '已选主节点')}</div>
    <div class="kpi-sub">${escape(routingModes[routing.mode]?.[0] || '')}
      ${main ? ' · ' + escape(protocolLabels[main.protocol] || main.protocol) : ''}
      ${online && location ? ` · <code>${escape(location)}</code>` : ''}</div>
    ${entranceTest(model)}
    <div class="btn-group">${button('选最快节点','pick-fastest',{kind:'sm ghost',glyph:'spark',disabled:!canProbe || !nodes.length})}
      ${button('切回上一节点','rollback',{kind:'sm ghost',glyph:'undo',disabled:!status.previousNodeId})}</div>
  </article>`
}

function aiOutletView(model) {
  const {status, routing, nodes} = model
  const online = proxyIsOnline(status)
  const supported = supportsAi(routing.mode)
  const ai = nodes.find(node => node.id === routing.aiNodeId)
  const services = (routing.aiGroups || []).map(group => groups[group]).filter(Boolean).join(' / ')
  const usable = Boolean(routing.aiPolicyEnabled && ai && services)
  let title = '按当前分流规则'
  let label = '未启用'
  let detail = 'AI 服务随当前分流规则出站，可按需设置专用节点。'
  if (!supported) {
    label = '当前模式不使用'
    title = routing.mode === 'direct' ? '随当前模式直连' : '随当前模式走主出口'
    detail = routing.mode === 'all' && !status.activeNodeId
      ? '全局代理下，AI 服务也要等主节点选定后才能走代理。'
      : 'AI 专用出口适用于「绕过大陆」和「按域名分流」。'
  } else if (routing.aiPolicyEnabled && !usable) {
    label = '等待配置'
    detail = '选定专用节点与 AI 服务后才会启用专用出口。'
  } else if (usable) {
    title = ai.name
    label = online ? (ai.id === status.activeNodeId ? '与主出口共用节点' : '已启用') : '已暂停'
    detail = services
  }
  return `<article class="kpi ai"><div class="kpi-top"><span>AI 专用出口 · 可选</span>${pill(label,usable && supported && online ? 'purple' : 'off')}</div>
    <div class="kpi-main">${escape(title)}</div><p class="kpi-sub">${escape(detail)}</p>
    ${usable && supported && online ? `<div class="pill-row">${probeBadge(probeFor(ai,'openai'),'节点 → OpenAI')}</div>` : ''}
    <div class="btn-group">${button('配置 AI 专口','go-routing',{kind:'sm soft'})}
      ${supported && routing.aiPolicyEnabled ? button('关闭专口','toggle-ai',{kind:'sm ghost'})
        : supported && ai && services ? button('启用专口','toggle-ai',{kind:'sm ghost'}) : ''}</div>
  </article>`
}

export function overviewView(model) {
  const {status} = model
  const enabled = proxyIsEnabled(status)
  const online = proxyIsOnline(status)
  return `<div class="stack">
    ${!enabled ? '<p class="power-banner"><strong>代理服务已关闭</strong>节点和分流设置已保留，开启后即使用当前配置。</p>'
      : !online ? '<p class="power-banner warning"><strong>代理服务已开启</strong>内核暂不可用，可尝试重启独立内核。</p>' : ''}
    <div class="hero-kpis">
      ${mainOutletView(model)}
      ${aiOutletView(model)}
      ${endpointView(model)}
    </div>
    <section id="overview-traffic" class="card">${overviewTraffic(model.traffic,status)}</section>
    ${routeTest(model)}
  </div>`
}

const statusFilters = {all:'全部',ok:'可用',blocked:'受限',error:'失败'}
const latencyFilters = {all:'全部',ok:'TCP 可达',error:'TCP 失败'}

function measuredNode(node, model) {
  return model.nodeMethod === 'site' ? probeFor(node,model.probeTarget) : node.latency
}

function nodeCard(node, model) {
  const main = node.id === model.status.activeNodeId
  const ai = node.id === model.routing.aiNodeId
  const site = model.nodeMethod === 'site'
  const probe = measuredNode(node,model)
  const {text,latency,shade} = describeProbe(probe)
  const region = regionFor(node)
  const tier = shade === 'err' ? 'bad' : shade === 'warn' ? 'warn' : Number.isFinite(latency)
    ? latency < 120 ? 'good' : latency <= 280 ? 'warn' : 'bad'
    : shade === 'ok' ? 'good' : 'idle'
  const width = Number.isFinite(latency) ? Math.max(4, latency / 3.2) : shade === 'err' ? 100 : shade === 'warn' ? 72 : 0
  const latencyStyle = {good:'lat-fast',warn:'lat-mid',bad:'lat-bad',idle:''}[tier]
  return `<article class="node-card${main ? ' selected' : ''}${ai ? ' ai-pinned' : ''}">
      <button type="button" class="nc-pick" data-action="activate" data-id="${escape(node.id)}" aria-label="${escape(main ? '主出口 ' + node.name : '设为主出口 ' + node.name)}"${main ? ' disabled' : ''}>
        <span class="nc-top"><span class="nc-name">${region ? `<span class="nc-region mono">${escape(region)}</span>` : ''}${escape(node.name)}</span>
        <span class="nc-reading"><span>${site ? escape(targetLabel(model)) : 'TCP'}</span>
          <span class="nc-latency ${latencyStyle}">${escape(text)}</span></span></span>${gauge(width,tier)}
      </button>
      <div class="nc-meta"><span class="mono">${escape(protocolLabels[node.protocol] || node.protocol || '—')}</span><span>${escape(node.sourceName || '手动')}</span></div>
      <div class="nc-foot"><div class="pill-row">
        ${main ? pill('主出口','brand') : ''}${ai ? pill(model.routing.aiPolicyEnabled && supportsAi(model.routing.mode) ? 'AI 专口' : 'AI 已指定','purple') : ''}
        ${node.retained ? pill('订阅已移除','warn') : ''}</div>
        <div class="btn-group">
          ${button(ai ? 'AI 专口' : '设为 AI', 'set-ai', {kind:'sm ghost',id:node.id,disabled:!supportsAi(model.routing.mode) || (ai && model.routing.aiPolicyEnabled),label:'设为 AI 专口 ' + node.name})}
          ${button('', 'probe-node', {kind:'sm icon ghost',glyph:'activity',id:node.id,disabled:!canMeasureNodes(model.status,model.nodeMethod),label:(site ? '检测站点 ' : '测速 ') + node.name})}
          ${button('', 'edit-node', {kind:'sm icon ghost',glyph:'edit',id:node.id,label:'编辑 ' + node.name})}
          ${button('', 'delete-node', {kind:'sm icon ghost',glyph:'trash',id:node.id,disabled:main,label:'删除 ' + node.name})}
        </div>
      </div>
    </article>`
}

function visibleNodes(model) {
  const query = model.nodeQuery.trim().toLocaleLowerCase()
  let shown = model.nodes.filter(node => {
    const status = measuredNode(node,model)?.status
    return (model.nodeStatus === 'all' || status === model.nodeStatus || (model.nodeStatus === 'error' && status === 'degraded')) &&
      [node.name,node.protocol,protocolLabels[node.protocol],regionFor(node)].some(value => String(value ?? '').toLocaleLowerCase().includes(query))
  })
  if (model.nodeSort === 'latency') {
    const latency = node => {
      const result = measuredNode(node,model)
      return result?.status === 'ok' && Number.isFinite(result.latencyMs) ? result.latencyMs : Infinity
    }
    shown.sort((a,b)=>latency(a)-latency(b))
  }
  if (model.nodeSort === 'name') shown.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'))
  return shown
}

export function cardsView(model) {
  const shown = visibleNodes(model)
  if (shown.length) return shown.map(node => nodeCard(node,model)).join('')
  return `<div class="card grid-full">${model.nodes.length
    ? empty('nodes','没有匹配的节点',model.nodeMethod === 'site' ? '调整搜索条件或检测目标后重试。' : '调整搜索或筛选条件后重试。', button('清除筛选','reset-nodes',{kind:'sm soft'}))
    : empty('nodes','还没有代理节点','可添加订阅，或从现有配置批量导入。',button('前往订阅与导入','go-subscriptions',{kind:'soft',glyph:'arrow'}))}</div>`
}

export function nodesView(model) {
  const site = model.nodeMethod === 'site'
  const count = model.nodes.filter(node => measuredNode(node,model)?.status === 'ok').length
  const canProbe = canMeasureNodes(model.status,model.nodeMethod)
  const enabled = proxyIsEnabled(model.status)
  const metric = site ? '站点响应时间' : '节点延迟'
  const available = site ? `${count} 个可访问 ${escape(targetLabel(model))}` : `${count} 个 TCP 可达`
  return `<div class="stack"><section class="node-toolbar" aria-label="节点筛选">
    <div class="toolbar filter-row node-test-mode"><div class="mode-switch" role="group" aria-label="节点测试方式">
      <button type="button" class="mode-btn" data-action="set-node-method" data-id="latency" aria-pressed="${!site}">节点测速</button>
      <button type="button" class="mode-btn" data-action="set-node-method" data-id="site" aria-pressed="${site}">站点连通性检测</button>
    </div><span class="hint">${metric}</span></div>
    <div class="toolbar-left"><label class="sr-only" for="node-search">搜索节点</label>
      <input type="search" class="search-input node-search" id="node-search" value="${escape(model.nodeQuery)}" placeholder="搜索节点名、地区或协议…">
      ${site ? targetSelector(model,'node-target') : ''}
      <label>排序 <select id="node-sort" class="sel">
        ${option('latency',site ? '响应时间优先' : '节点延迟优先',model.nodeSort)}${option('name','名称排序',model.nodeSort)}${option('default','默认顺序',model.nodeSort)}
      </select></label>
    </div>
    <div class="btn-group">${button(site ? '检测全部节点' : '全部测速','probe-all',{kind:'sm soft',glyph:'activity',disabled:!canProbe || !model.nodes.length})}
      ${button('选最快可用','pick-fastest',{kind:'sm brand',glyph:'spark',disabled:!canProbe || !model.nodes.length})}
      ${site ? button('清理不可达','prune',{kind:'sm danger',disabled:!model.nodes.length}) : ''}
    </div>
    <div class="toolbar filter-row"><div class="filter-actions" aria-label="按测试结果筛选">${Object.entries(site ? statusFilters : latencyFilters).map(([value,label]) =>
      `<button type="button" class="btn sm ghost" data-action="filter-nodes" data-id="${value}" aria-pressed="${model.nodeStatus === value}">${label}</button>`).join('')}</div>
      <small class="hint">${model.nodes.length} 个节点 · ${canProbe ? available : '站点检测暂不可用，列表显示已有结果'}</small></div>
    <div class="probe-guide">${site
      ? `<p>NAS 容器分别经各节点访问所选站点，可在选择主出口前检测。${enabled ? '' : '代理关闭时使用临时通道，HTTP 和 SOCKS5 入口保持关闭。'}</p>`
      : '<p>测量 NAS 容器连到节点服务器端口的 TCP 耗时。选最快按此延迟排序，指定站点能否访问可另做连通性检测。</p>'}</div></section>
    <div class="node-grid" id="node-grid">${cardsView(model)}</div></div>`
}

function groupChoices(name, available, selected) {
  return `<div class="choices">${available.map(id => `<label class="choice"><input type="checkbox" name="${name}" value="${id}"${checked(selected.includes(id))}> ${groups[id]}</label>`).join('')}</div>`
}

function settingSwitch(name, label, value, disabled = false) {
  return `<label class="row-setting switch-field"><b>${label}</b><input type="checkbox" class="switch-input" role="switch" name="${name}"${checked(value)}${disabled ? ' disabled' : ''}></label>`
}

export function routingView(model) {
  const {status} = model
  const online = proxyIsOnline(status)
  const config = {...model.routing,...model.routingDraft}
  const {mode,proxyPort,socksEnabled,socksPort,unmatched,aiPolicyEnabled,aiNodeId} = config
  const aiMode = supportsAi(model.routing.mode)
  return `<div class="stack">
    <section class="card"><div class="section-head"><div><h2>出站模式</h2><p class="hint">分流规则仅适用于显式使用本机入口的容器内应用。</p></div></div>
      <div class="mode-cards">${modeView(mode,true)}</div></section>
    <div class="grid-2">
      <section class="card"><div class="section-head"><div><h2>AI 服务专用分流</h2>
        <p class="hint">命中所选 AI 服务的请求优先走专用出口。</p></div>${pill(aiMode ? '支持当前模式' : '当前模式不运行','purple')}</div>
        <form id="ai-form" class="form">
          ${settingSwitch('aiPolicyEnabled','启用 AI 服务独立出口',aiPolicyEnabled,!aiMode)}
          <label class="field"><span>AI 专用节点</span><select name="aiNodeId"${aiMode ? '' : ' disabled'}>${option('','请选择节点',aiNodeId || '')}
          ${model.nodes.map(node => {
            const result = node.latency
            const latency = result?.status === 'ok' && Number.isFinite(result.latencyMs) ? ` · TCP ${result.latencyMs} ms` : ''
            return option(node.id,node.name+latency,aiNodeId)
          }).join('')}</select></label>
          <fieldset${aiMode ? '' : ' disabled'}><legend>服务范围</legend>${groupChoices('aiGroups',['openai','anthropic','gemini'],config.aiGroups || ['openai','anthropic','gemini'])}</fieldset>
          <div class="btn-group"><button type="submit" class="btn brand" data-busy-lock${aiMode ? '' : ' disabled'}>保存 AI 策略</button></div>
          <p id="ai-error" class="form-error" role="alert" hidden></p></form>
      </section>
      <section class="card stack"><div><h2>接入容器内应用</h2>
        <p class="hint">应用需在同一容器或共享代理的网络命名空间。回环入口只影响已接入的客户端。</p></div>
        <pre class="log-term"><code>${escape(connectCommand(status,'env') || 'HTTP 代理尚未就绪')}
${escape(connectCommand(status,'curl'))}</code></pre>
        <p class="hint">${online ? '也可以直接在应用中填入 HTTP 或 SOCKS5 地址。SOCKS5 入口须先启用。' : '入口暂未监听。配置仍可保存，等待代理恢复后再接入应用。'}</p>
        <div class="btn-group">${button('复制环境变量','copy-env',{kind:'sm soft',disabled:!online || !httpAddress(status)})}
          ${button('复制 curl 命令','copy-curl',{kind:'sm soft',disabled:!online || !httpAddress(status)})}${socksAddress(status) ? button('复制 SOCKS5','copy-socks',{kind:'sm soft',disabled:!online}) : ''}</div>
        <details class="connect-example"><summary>DeepSeek Harness 接入示例</summary>
          <p class="hint">DSH 可以使用本机 HTTP 地址，已有专用 HTTP 转接时可仅将目标域名的出站指向这里。接入后新建会话验证流式回复。</p>
        </details>
      </section>
    </div>
    ${routeTest(model)}
    <section class="card"><details class="settings-details"${model.routingExpanded ? ' open' : ''}><summary>监听端口与域名设置</summary>
      <form id="routing-form" class="form" autocomplete="off">
        <div class="form-grid">
          <label class="field"><span>HTTP 代理端口</span><input type="number" inputmode="numeric" name="proxyPort" min="1024" max="65535" value="${escape(proxyPort)}" required></label>
          <div><label class="choice"><input type="checkbox" name="socksEnabled" id="socks-enabled"${checked(socksEnabled)}> 启用 SOCKS5 入口</label></div>
          <label class="field" id="socks-field"${socksEnabled ? '' : ' hidden'}><span>SOCKS5 端口</span><input type="number" inputmode="numeric" name="socksPort" min="1024" max="65535" value="${escape(socksPort)}"${socksEnabled ? ' required' : ''}></label>
        </div>
        ${mode === 'domains' ? `<fieldset class="form-divider"><legend>代理域名预设</legend>${groupChoices('groups',Object.keys(groups),config.groups || [])}</fieldset>
          <label class="field"><span>自定义域名</span><textarea name="domains" spellcheck="false" placeholder="每行一个域名">${escape(Array.isArray(config.domains) ? config.domains.join('\n') : config.domains)}</textarea></label>
          <label class="field"><span>未匹配的请求</span><select name="unmatched">${option('reject','拒绝连接',unmatched)}${option('direct','本机直连',unmatched)}</select></label>` : ''}
        <p class="hint">端口变化会短暂断开连接。保存后，请更新已接入应用的代理地址。</p>
        <p id="routing-error" class="form-error" role="alert" hidden></p>
        <div class="btn-group"><button class="btn brand" type="submit" data-busy-lock>保存端口与域名</button></div>
      </form>
    </details></section>
  </div>`
}

function dateLabel(value) {
  if (!value) return '—'
  const date = new Date(typeof value === 'number' && value < 100000000000 ? value * 1000 : value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN',{hour12:false}) : '—'
}

function quotaView(userinfo) {
  if (!userinfo) return '<p class="hint">此订阅未提供流量配额。</p>'
  const used = (Number(userinfo.upload) || 0) + (Number(userinfo.download) || 0)
  const total = Number(userinfo.total) || 0
  const percent = total > 0 ? used / total * 100 : 0
  const expiry = userinfo.expire ? dateLabel(userinfo.expire) : ''
  const days = userinfo.expire ? Math.ceil((Number(userinfo.expire) * 1000 - Date.now()) / 86400000) : null
  return `<div class="stack quota"><div class="toolbar mono"><span>流量配额</span><strong>${bytes(used)}${total > 0 ? ' / ' + bytes(total) : ''}</strong></div>
    ${total > 0 ? gauge(percent,percent > 95 ? 'bad' : percent > 85 ? 'warn' : 'brand','large') : ''}
    ${expiry ? `<div class="toolbar">${pill(days <= 0 ? '已到期' : '剩余 ' + days + ' 天', days <= 0 ? 'err' : days <= 7 ? 'warn' : 'ok')}<span class="hint mono">${escape(expiry)}</span></div>` : '<p class="hint">订阅未提供到期时间。</p>'}</div>`
}

function subscriptionCard(item) {
  return `<article class="sub-card">
    <div class="sub-title"><div><h3>${escape(item.name)}</h3><p class="hint mono">${escape(item.urlSummary || '')}</p></div>${pill((Number(item.nodeCount)||0)+' 个节点','brand')}</div>
    <span class="hint">最近更新 <time class="mono">${escape(dateLabel(item.updatedAt ?? item.lastRefreshedAt))}</time>${item.retainedCount ? ' · 保留 ' + Number(item.retainedCount) + ' 个使用中的节点' : ''}</span>
    ${quotaView(item.userinfo)}
    <div class="toolbar">
      <label class="field"><span>自动更新</span><select class="sel" data-sub-frequency data-id="${escape(item.id)}" data-busy-lock>${[[0,'仅手动'],[12,'每 12 小时'],[24,'每 24 小时'],[168,'每 7 天']].map(([value,label])=>option(value,label,item.autoRefreshHours ?? 0)).join('')}</select></label>
      <div class="btn-group">${button('刷新','refresh-sub',{kind:'sm soft',glyph:'refresh',id:item.id,label:'刷新 ' + item.name})}
        ${button('删除','delete-sub',{kind:'sm danger',id:item.id,label:'删除 ' + item.name})}</div>
    </div>
  </article>`
}

export function subscriptionsView(model) {
  return `<div class="stack">
    <section class="card"><div class="section-head"><div><h2>导入节点</h2><p class="hint">支持 Clash YAML、Base64、多行分享链接或 Xray JSON。</p></div></div>
      <div class="btn-group">${button('添加订阅','new-sub',{kind:'brand',glyph:'link'})}${button('粘贴批量导入','import-quick',{kind:'soft',glyph:'code'})}${button('手动新增节点','new-node',{kind:'soft',glyph:'plus'})}</div>
    </section>
    <div class="toolbar"><h2>订阅列表</h2>${button('全部刷新','refresh-all-subs',{kind:'sm soft',glyph:'refresh',disabled:!model.subscriptions.length})}</div>
    ${model.subscriptions.length ? `<div class="grid-2">${model.subscriptions.map(subscriptionCard).join('')}</div>`
      : `<section class="card">${empty('link','暂无订阅','添加 HTTPS 订阅后可随时刷新节点。')}</section>`}
  </div>`
}

export function guardSummary(guard) {
  return `<dl class="guard-summary">
    <div><dt>上次巡检</dt><dd class="mono">${escape(dateLabel(guard?.lastCheckedAt ?? guard?.lastCheckAt))}</dd></div>
    <div><dt>连续失败 / 累计切换</dt><dd class="mono">${Number(guard?.consecutiveFailures) || 0} / ${Number(guard?.switchCount ?? guard?.failoversCount) || 0}</dd></div>
    <div><dt>最近事件</dt><dd>${escape(guard?.lastReason || '—')}</dd></div>
    ${guard?.lastSwitchReason ? `<div><dt>最近切换原因</dt><dd>${escape(guard.lastSwitchReason)}</dd></div>` : ''}</dl>`
}

export function filteredLogs(model) {
  const query = model.logQuery.trim().toLocaleLowerCase()
  return model.logLines.filter(line=>String(line).toLocaleLowerCase().includes(query)).join('\n')
}

export function guardView(model) {
  const {guard,status} = model
  const fields = model.guardDraft || guard || {}
  const enabled = proxyIsEnabled(status)
  const online = proxyIsOnline(status)
  const runtime = online ? pill('运行中','ok') : enabled ? pill('内核暂不可用','warn') : pill('代理已关闭')
  return `<div class="stack">
    <div class="grid-2">
      <section class="card stack">
        <div class="toolbar"><div><h2>自动故障转移</h2><p class="hint">${online ? '连续探测失败后，从可用的节点中切换至最快的主出口。' : '入口暂未监听。已启用的守护会在代理恢复运行时继续巡检。'}</p></div>
        ${guard?.enabled ? (online ? pill('已启用','ok') : pill('已暂停')) : pill('已关闭')}</div>
        <form id="guard-form" class="form">
          ${settingSwitch('enabled','启用自动故障转移',fields.enabled)}
          <div class="form-grid">
            <label class="field"><span>检测周期</span><select name="intervalSec">${[60,180,300,600].map(value=>option(value,value+' 秒',fields.intervalSec ?? 180)).join('')}</select></label>
            <label class="field"><span>连续失败阈值</span><select name="failureThreshold">${[2,3,...(Number(fields.failureThreshold) === 4 ? [4] : []),5].map(value=>option(value,value+' 次',fields.failureThreshold ?? 3)).join('')}</select></label>
          </div>
          <label class="field"><span>探测目标</span><select name="target">${model.probeTargets.map(target=>option(target.id,target.label,fields.target || 'cloudflare')).join('')}</select></label>
          <p id="guard-error" class="form-error" role="alert" hidden></p>
          <div class="btn-group"><button type="submit" class="btn brand" data-busy-lock>保存守护设置</button></div>
        </form>
        <div id="guard-summary">${guardSummary(guard)}</div>
      </section>
      <section class="card stack">
        <div class="toolbar"><div><h2>独立 Xray 内核</h2><p class="hint">仅监听回环地址，独立于 OpenClaw 的 10808。</p></div>${runtime}</div>
        <dl class="runtime-list"><div><dt>内核版本</dt><dd class="mono">${escape(status.version || '—')}</dd></div>
          <div><dt>运行时长</dt><dd class="mono">${online ? duration(model.traffic?.uptimeSec ?? status.uptimeSec) : '—'}</dd></div>
          <div><dt>${online ? '当前主出口' : '选定主出口'}</dt><dd>${escape(status.activeNodeName || '未选择')}</dd></div></dl>
        <div class="row-setting"><div><b>HTTP 入口</b><span class="mono">${escape(httpAddress(status) || '—')}${online || !httpAddress(status) ? '' : ' · 未监听'}</span></div></div>
        <div class="row-setting"><div><b>SOCKS5 入口</b><span class="mono">${escape(socksAddress(status) || '未启用')}${online || !socksAddress(status) ? '' : ' · 未监听'}</span></div></div>
        <div class="btn-group">${button('重启内核','restart',{kind:'soft',glyph:'refresh',disabled:!enabled})}
          ${button('回退上一个节点','rollback',{kind:'soft',glyph:'undo',disabled:!status.previousNodeId})}</div>
      </section>
    </div>
    <section class="card stack"><div class="section-head"><div><h2>审计与运行日志</h2><p class="hint">显示最近的脱敏运行记录。</p></div>
      <div class="btn-group">${button('刷新日志','refresh-logs',{kind:'sm soft',glyph:'refresh'})}${button('复制日志','copy-logs',{kind:'sm soft',glyph:'copy'})}</div></div>
      <label class="sr-only" for="log-search">搜索日志</label><input class="search-input log-search" type="search" id="log-search" value="${escape(model.logQuery)}" placeholder="按关键字筛选日志">
      <pre id="log-term" class="log-term" tabindex="0">${escape(filteredLogs(model) || '暂无匹配记录。')}</pre>
    </section>
  </div>`
}
export function importView() {
  return `<label class="field"><span>节点内容</span>
    <textarea name="text" class="mono" required spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" maxlength="1048576" placeholder="粘贴 Clash YAML、Base64、分享链接或 Xray JSON"></textarea>
  </label><p class="hint">自动识别格式。节点凭据保存在此应用的私有目录。</p>`
}

export function subForm() {
  return `<label class="field"><span>订阅名称</span><input name="name" required maxlength="80" placeholder="例如 我的订阅"></label>
    <label class="field"><span>HTTPS 订阅地址</span><input type="password" name="url" required maxlength="8192" inputmode="url" autocomplete="new-password" spellcheck="false" placeholder="https://"></label>
    <p class="hint">添加后会立即刷新一次。列表只显示脱敏地址。</p>`
}

const ssMethods = [
  'aes-256-gcm', 'aes-128-gcm', 'chacha20-ietf-poly1305', 'chacha20-poly1305',
  'xchacha20-ietf-poly1305', 'xchacha20-poly1305', '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305',
]

function field(name, label, {value = '', type = 'text', placeholder = '', max = 256, required = false, limit = '', autocomplete = 'off'} = {}) {
  const limits = type === 'number' ? limit : ` maxlength="${max}"`
  return `<label class="field"><span>${label}</span><input name="${name}" type="${type}" value="${escape(value)}" placeholder="${escape(placeholder)}"${limits} autocomplete="${autocomplete}" spellcheck="false"${required ? ' required' : ''}></label>`
}

function selectField(name, label, values, selectedValue, disabled = false) {
  return `<label class="field"><span>${label}</span><select name="${name}"${disabled ? ' disabled' : ''}>${values.map(value => {
    const [id, display] = Array.isArray(value) ? value : [value, value]
    return `<option value="${escape(id)}"${selectedValue === id ? ' selected' : ''}>${escape(display)}</option>`
  }).join('')}</select></label>`
}

export function nodeFields(protocol, values = {}, edit = false) {
  const secret = (name, label, required) => field(name, label, {
    type:'password', placeholder: edit ? '留空以保留' : '',
    max: 4096, required: required && !edit, autocomplete: 'new-password',
  })
  const connection = [
    field('address', '服务器地址', {value: values.address, placeholder: edit ? '留空以保留' : 'example.com', required: !edit}),
    field('port', '端口', {type:'number', value: values.port, limit:' min="1" max="65535" inputmode="numeric"', required:true}),
  ]
  if (protocol === 'ss') {
    const methods = values.method && !ssMethods.includes(values.method) ? [values.method, ...ssMethods] : ssMethods
    return [...connection, selectField('method', '加密方式', methods, values.method || ssMethods[0]), secret('password', '密码', true)].join('')
  }

  if (protocol === 'trojan') connection.push(secret('password', '密码', true))
  else connection.push(secret('uuid', 'UUID', true))

  const security = values.security || (protocol === 'trojan' ? 'tls' : 'none')
  const transports = ['tcp', 'ws', 'grpc', 'xhttp']
  const transport = values.transport || 'tcp'
  const securityOptions = protocol === 'vless' ? ['none', 'tls', 'reality'] : (protocol === 'trojan' ? ['tls'] : ['none', 'tls'])
  if (!securityOptions.includes(security)) securityOptions.push(security)
  if (!transports.includes(transport)) transports.push(transport)
  connection.push(selectField('security', '传输安全', securityOptions, security))
  connection.push(selectField('transport', '传输方式', transports, transport))
  if (protocol === 'vless') connection.push(field('flow', 'Flow', {value: values.flow, placeholder: '可选'}))
  if (protocol === 'vmess') {
    connection.push(field('alterId', 'Alter ID', {type:'number', value: values.alterId ?? 0, limit:' min="0" max="65535" inputmode="numeric"'}))
    connection.push(field('cipher', 'VMess 加密', {value: values.cipher ?? 'auto'}))
  }
  if (security !== 'none') {
    connection.push(field('sni', 'SNI', {value: values.sni, placeholder: edit ? '留空以保留' : '', required: security === 'reality' && !edit}))
    connection.push(field('fingerprint', 'TLS 指纹', {value: values.fingerprint, placeholder: '例如 chrome'}))
  }
  if (security === 'reality') {
    connection.push(secret('publicKey', 'Reality 公钥', true), secret('shortId', 'Reality Short ID', false))
  }
  if (transport === 'grpc') connection.push(field('serviceName', 'gRPC 服务名', {value: values.serviceName, placeholder: edit ? '留空以保留' : '', required: !edit}))
  if (transport === 'ws' || transport === 'xhttp') {
    connection.push(field('path', '请求路径', {value: values.path, placeholder: '可选'}))
    connection.push(field('host', 'Host', {value: values.host, placeholder: '可选'}))
  }
  return connection.join('')
}

export function manualView(protocol, values, edit) {
  return `<div class="form-grid">
    ${field('name', '节点名称', {value: values.name, required: true, max: 120})}
    ${selectField('protocol', '协议', [['ss','Shadowsocks'], ['vless','VLESS'], ['vmess','VMess'], ['trojan','Trojan']], protocol, edit)}
  </div>
  <div id="protocol-fields" class="form-grid">${nodeFields(protocol, values, edit)}</div>
  ${edit ? '<p class="hint">凭据不会回填。地址或凭据留空时保留原值。</p>' : ''}`
}

export function dialogView(title, content, {submit, danger, rootClass = '', disabled = false} = {}) {
  return `<header class="dialog-header"><h2 id="dialog-title">${escape(title)}</h2>
    ${button('', 'close-dialog', {kind: 'sm icon', glyph: 'close', label: '关闭', disabled})}
  </header>
  <div class="dialog-body ${rootClass}">
    ${submit ? `<form id="dialog-form" class="form" autocomplete="off">${content}
      <p id="dialog-error" class="form-error" role="alert" hidden></p>
      <p id="dialog-busy" class="busy" role="status" hidden></p>
    </form>` : content}
  </div>
  <footer class="dialog-footer">
    ${button(submit ? '取消' : '关闭', 'close-dialog', {disabled})}
    ${submit ? `<button type="submit" class="btn ${danger ? 'danger' : 'brand'}" form="dialog-form"${disabled ? ' disabled' : ''}>${escape(submit)}</button>` : ''}
  </footer>`
}
