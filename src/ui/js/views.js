const iconPaths = {
  activity: '<path d="M2 12h4l3-7 4 14 3-7h6"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  code: '<path d="m9 6-6 6 6 6m6-12 6 6-6 6"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  link: '<path d="M10 13.5a4 4 0 0 0 5.6 0l3.2-3.2a4 4 0 1 0-5.6-5.6l-1.8 1.8m2.6 4a4 4 0 0 0-5.6 0l-3.2 3.2a4 4 0 1 0 5.6 5.6l1.8-1.8"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.1M4 12h.1M4 18h.1"/>',
  logs: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6m-6 4h6m-6 4h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.4 6M20 4v7h-7"/>',
  undo: '<path d="M9 5 4 10l5 5m-5-5h10a5 5 0 1 1 0 10h-2"/>',
}

export const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character])

export function icon(type) {
  return `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${iconPaths[type]}</svg>`
}

function labelAttrs(label) {
  return label ? ` aria-label="${escape(label)}" title="${escape(label)}"` : ''
}

export function button(text, action, {kind = '', glyph, id, disabled, label} = {}) {
  return `<button type="button" class="button ${kind}" data-action="${action}"${id === undefined ? '' : ` data-id="${escape(id)}"`}${disabled ? ' disabled' : ''}${labelAttrs(label)}>${glyph ? icon(glyph) : ''}${escape(text)}</button>`
}

function chip(text, tone = '') {
  return `<span class="chip ${tone}"><span class="chip-dot" aria-hidden="true"></span>${escape(text)}</span>`
}

export function describeProbe(probe) {
  switch (probe?.status) {
    case 'ok': return {text: Number.isFinite(probe.latencyMs) ? `${probe.latencyMs} ms · 可达` : '可达', tone: 'ok'}
    case 'blocked': return {text: '地区或策略受限', tone: 'warn'}
    case 'degraded': return {text: probe.statusCode ? `HTTP ${probe.statusCode} · 异常` : '响应异常', tone: 'warn'}
    case 'error': return {text: /^(?:timeout|timed.out|(?:请求)?超时)$/i.test(probe.reason ?? '') ? '超时' : '不可达', tone: 'error'}
    default: return {text: '未测', tone: ''}
  }
}

function probeChip(probe) {
  const {text, tone} = describeProbe(probe)
  return chip(text, tone)
}

export function describeProbeRoute(route) {
  return {
    'selected-node': '经所选节点',
    'routing-policy': '按当前分流规则',
    direct: '本机直连',
  }[route] || ''
}

export function probeFor(probes, legacy, targetId) {
  return probes?.[targetId] ?? (targetId === 'openai' ? legacy : null)
}

const routingModes = {
  all: {label: '全局代理', description: '此入口收到的请求全部经所选节点发出。'},
  'bypass-cn': {label: '绕过中国大陆', description: '局域网和中国大陆地址直连，其余请求经所选节点发出。'},
  domains: {label: '按域名分流', description: '命中的域名经所选节点发出，其余请求按下方设置处理。'},
  direct: {label: '全部直连', description: '此入口收到的请求全部从本机直连。'},
}

export function routingDescription(mode) {
  return routingModes[mode]?.description || ''
}

function liveStatus(model, target) {
  const {status, busy, probeTargets, routing} = model
  const {running, version, activeNodeName, previousNodeName, previousNodeId, activeNodeId, activeProbe, activeProbes, proxyAddress, socksAddress} = status
  const result = probeFor(activeProbes, activeProbe, target.id)
  const route = describeProbeRoute(result?.route)
  const detail = [result?.statusCode && `HTTP ${result.statusCode}`, route].filter(Boolean).join(' · ')
  const mode = routing?.mode || status.routing?.mode
  return `<section class="card status-card" aria-labelledby="status-heading">
    <div class="status-top">
      <div class="status-label"><h2 id="status-heading">代理状态</h2>
        ${chip(running ? '运行中' : '已停止', running ? 'ok' : '')}
        ${version ? `<small>${escape(/^xray\b/i.test(version) ? version : 'Xray ' + version)}</small>` : ''}
      </div>
      <div class="status-tools">
        <label class="target-picker">测速目标
          <select class="filter-select" id="probe-target" data-busy-lock${probeTargets?.length === 1 ? ' disabled' : ''}>${(probeTargets || [target]).map(option =>
            `<option value="${escape(option.id)}"${option.id === target.id ? ' selected' : ''}>${escape(option.label)}</option>`).join('')}</select>
        </label>
        ${button('运行日志', 'logs', {kind: 'sm', glyph: 'logs', disabled: !!busy})}
      </div>
    </div>
    <dl class="status-metrics">
      <div class="metric"><dt>所选节点</dt><dd>${escape(activeNodeName || '未选择')}${routingModes[mode] ? `<small class="hint">${routingModes[mode].label}</small>` : ''}</dd></div>
      <div class="metric"><dt>入口实测 · ${escape(target.label)}</dt><dd>${probeChip(result)}<small class="hint">${escape(detail || '通过本机 HTTP 入口测试')}</small></dd></div>
      <div class="metric"><dt>本机 HTTP 代理</dt><dd class="address"><code>${escape(proxyAddress || '未配置')}</code>
        ${proxyAddress ? button('', 'copy-proxy', {kind:'sm icon-only', glyph:'copy', label:'复制 HTTP 代理地址'}) : ''}</dd>
        ${socksAddress ? `<small class="hint socks">SOCKS5 <code>${escape(socksAddress)}</code></small>` : ''}
      </div>
    </dl>
    <div class="status-actions"><div class="button-row">
      ${button('实测当前入口', 'probe-active', {kind: 'soft', glyph: 'activity', disabled: !!busy || !running || (!activeNodeId && mode !== 'direct')})}
      ${button('切回上一节点', 'rollback', {glyph: 'undo', disabled: !!busy || !previousNodeId})}
      ${button('重启内核', 'restart', {glyph: 'refresh', disabled: !!busy})}
    </div>${previousNodeName ? `<small class="hint">上一节点 · ${escape(previousNodeName)}</small>` : ''}</div>
  </section>`
}

const protocolLabels = {ss: 'SS', shadowsocks: 'SS', vless: 'VLESS', vmess: 'VMess', trojan: 'Trojan'}

function nodeRow(node, model, targetId) {
  const active = node.id === model.status.activeNodeId
  const busy = !!model.busy
  const protocol = protocolLabels[node.protocol] || node.protocol || '—'
  return `<tr ${active ? 'class="active"' : ''}>
      <td class="node-identity">
        <div class="row-title"><strong class="node-name">${escape(node.name)}</strong>
          ${active ? chip('已选用', 'active') : ''}
          ${node.retained ? chip('订阅已移除', 'warn') : ''}
        </div><span class="row-sub">${escape([protocol, node.addressSummary].filter(Boolean).join(' · '))}</span>
      </td>
      <td class="node-source">${escape(node.sourceName || '手动')}</td>
      <td class="node-probe">${probeChip(probeFor(node.probes, node.probe, targetId))}</td>
      <td class="node-actions"><div class="button-row row-actions">
        ${button('测速', 'probe-node', {kind: 'sm', id: node.id, disabled: busy, label: '测速 ' + node.name})}
        ${button('编辑', 'edit-node', {kind: 'sm', id: node.id, disabled: busy, label: '编辑 ' + node.name})}
        ${button('删除', 'delete-node', {kind: 'sm danger', id: node.id, disabled: busy || active, label: '删除 ' + node.name})}
        ${active ? '' : button('切换使用', 'activate', {kind: 'sm soft', id: node.id, disabled: busy, label: '切换使用 ' + node.name})}
      </div></td>
    </tr>`
}

function sourceLabel(node) {
  return node.sourceName || '手动'
}

export function empty(glyph, title, detail, controls = '') {
  return `<div class="empty">
    <span class="empty-icon">${icon(glyph)}</span>
    <h3>${escape(title)}</h3><p class="hint">${escape(detail)}</p>
    ${controls ? `<div class="button-row">${controls}</div>` : ''}
  </div>`
}

export function nodesView(model) {
  const {nodes, filter, busy} = model
  const target = model.probeTargets?.find(option => option.id === model.probeTarget) || {id: 'openai', label: 'OpenAI'}
  const available = nodes.filter(node => probeFor(node.probes, node.probe, target.id)?.status === 'ok')
  const groups = [...new Set(nodes.map(sourceLabel))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const shown = (filter.available ? available : nodes).filter(node => !filter.source || sourceLabel(node) === filter.source)
  return `<div class="heading">
    <div><h1>代理节点</h1><p>查看代理入口，测试节点连通性并选择出口。</p></div>
    ${button('新增节点', 'new-node', {kind: 'primary', glyph: 'plus', disabled: !!busy})}
  </div>
  <div class="stack">
    ${liveStatus(model, target)}
    <section class="card list-card" aria-labelledby="list-heading">
      <div class="section-head"><div><h2 id="list-heading">节点列表</h2><p>${nodes.length} 个节点 · ${available.length} 个可访问 ${escape(target.label)}</p></div>
        ${button('全量测速', 'probe-all', {glyph: 'activity', disabled: !!busy || nodes.length === 0})}
      </div>
      ${nodes.length ? `<div class="filters">
        <label class="choice"><input type="checkbox" id="only-available"${filter.available ? ' checked' : ''}> 仅看可用</label>
        <label class="sr-only" for="source-filter">按来源筛选</label>
        <select class="filter-select" id="source-filter">
          <option value="">全部来源</option>
          ${groups.map(group => `<option value="${escape(group)}"${group === filter.source ? ' selected' : ''}>${escape(group)}</option>`).join('')}
        </select>
      </div>` : ''}
      ${shown.length ? `<table class="table">
        <caption class="sr-only">代理节点及 ${escape(target.label)} 实测结果</caption>
        <thead><tr><th scope="col">节点</th><th scope="col">来源</th><th scope="col">${escape(target.label)} 实测</th><th scope="col">操作</th></tr></thead>
        <tbody>${shown.map(node => nodeRow(node, model, target.id)).join('')}</tbody>
      </table>` : nodes.length
        ? empty('list', '没有匹配的节点', '调整来源或取消「仅看可用」后重试。', button('清除筛选', 'reset-filter'))
        : empty('list', '先添加一个代理节点', '可导入 Xray 配置、分享链接或订阅。', button('前往订阅与导入', 'go-sources', {kind: 'soft', glyph: 'arrow'}))}
    </section>
  </div>`
}

function actionCard(title, message, glyph, action, busy) {
  return `<button type="button" class="card action-card" data-action="${action}"${busy ? ' disabled' : ''}>
    <span class="empty-icon">${icon(glyph)}</span><strong>${title}</strong><small>${message}</small>
  </button>`
}

function subscriptionRow(subscription, busy) {
  const date = new Date(subscription.updatedAt || 0)
  const updated = subscription.updatedAt && Number.isFinite(date.valueOf()) ? date.toLocaleString('zh-CN', {hour12: false}) : ''
  return `<li>
    <div><div class="row-title"><strong class="node-name">${escape(subscription.name)}</strong>
      ${subscription.retainedCount ? chip(`保留 ${subscription.retainedCount} 个节点`, 'warn') : ''}
      </div><span class="row-sub">${escape(subscription.urlSummary || '')}</span>
      <span class="row-sub">${Number(subscription.nodeCount) || 0} 个节点${updated ? ' · 更新于 ' + escape(updated) : ''}</span>
    </div>
    <div class="button-row">
      ${button('刷新', 'refresh-sub', {kind: 'sm', glyph: 'refresh', id: subscription.id, disabled: !!busy, label: '刷新 ' + subscription.name})}
      ${button('删除', 'delete-sub', {kind: 'sm danger', id: subscription.id, disabled: !!busy, label: '删除 ' + subscription.name})}
    </div>
  </li>`
}

export function sourceView(model) {
  const {subscriptions, busy} = model
  return `<div class="heading"><div><h1>订阅与导入</h1><p>导入已有节点，或从订阅更新节点列表。</p></div></div>
    <div class="stack">
      <div class="grid-two import-grid">
        ${actionCard('粘贴分享链接', '支持 SS、VLESS、VMess 和 Trojan，可一次粘贴多条。', 'link', 'import-uri', busy)}
        ${actionCard('导入 Xray 节点', '粘贴单个或多个 outbound 对象，也可粘贴含 outbounds 的配置。', 'code', 'import-json', busy)}
        ${actionCard('手动添加', '填写节点的协议及连接参数。', 'plus', 'new-node', busy)}
      </div>
      <section class="card list-card" aria-labelledby="subscriptions-heading">
        <div class="section-head"><div><h2 id="subscriptions-heading">订阅源</h2><p>订阅刷新后，仍在使用的节点会保留。</p></div>
          ${button('添加订阅', 'new-sub', {kind:'primary', glyph:'plus', disabled: !!busy})}
        </div>
        ${subscriptions.length ? `<ul class="subscription-list">${subscriptions.map(subscription => subscriptionRow(subscription, busy)).join('')}</ul>`
          : empty('link', '暂无订阅', '添加 HTTPS 链接后可随时刷新。')}
      </section>
    </div>`
}

const ruleGroups = {openai: 'OpenAI / ChatGPT', anthropic: 'Anthropic Claude', gemini: 'Google Gemini', github: 'GitHub'}
const checked = condition => condition ? ' checked' : ''

export function routingView(model, draft) {
  const {mode, proxyPort, socksEnabled, socksPort, groups, domains, unmatched} = draft || model.routing
  const address = model.status.proxyAddress || `http://127.0.0.1:${Number(proxyPort) || 10820}`
  const socksAddress = model.status.socksAddress
  return `<div class="heading"><div><h1>分流与接入</h1><p>选择请求的出站方式，并为容器内应用配置代理入口。</p></div></div>
    <div class="grid-two">
      <section class="card card-pad help-card" aria-labelledby="routing-heading">
        <h2 id="routing-heading">分流设置</h2>
        <form id="routing-form" class="form" autocomplete="off">
          <div class="form-grid">
            <label class="field"><span>HTTP 代理端口</span>
              <input type="number" inputmode="numeric" id="proxy-port" name="proxyPort" min="1024" max="65535" required value="${escape(proxyPort)}"></label>
            <label class="field"><span>出站方式</span>
              <select name="mode" id="routing-mode" aria-describedby="routing-mode-hint">${Object.entries(routingModes).map(([value, entry]) =>
                `<option value="${value}"${mode === value ? ' selected' : ''}>${entry.label}</option>`).join('')}</select></label>
          </div>
          <p class="hint" id="routing-mode-hint" aria-live="polite">${escape(routingDescription(mode))}</p>
          <div class="form-section form" id="domain-fields"${mode !== 'domains' ? ' hidden' : ''}>
            <fieldset><legend>预设域名</legend><div class="choices">${Object.entries(ruleGroups).map(([id, label]) =>
              `<label class="choice"><input type="checkbox" name="groups" value="${id}"${checked(groups.includes(id))}> ${label}</label>`).join('')}</div>
            </fieldset>
            <label class="field"><span>自定义域名</span>
              <textarea name="domains" id="routing-domains" spellcheck="false" placeholder="example.com，每行一个域名">${escape(Array.isArray(domains) ? domains.join('\n') : domains)}</textarea>
            </label>
            <label class="field"><span>未匹配的请求</span>
              <select name="unmatched"><option value="reject"${unmatched === 'reject' ? ' selected' : ''}>拒绝请求</option><option value="direct"${unmatched === 'direct' ? ' selected' : ''}>本机直连</option></select></label>
          </div>
          <div class="form-section form">
            <fieldset><legend>可选入口</legend>
              <label class="choice"><input type="checkbox" name="socksEnabled" id="socks-enabled"${checked(socksEnabled)}> 启用本机 SOCKS5</label>
            </fieldset>
            <label class="field" id="socks-field"${socksEnabled ? '' : ' hidden'}><span>SOCKS5 代理端口</span>
              <input type="number" inputmode="numeric" name="socksPort" min="1024" max="65535" value="${escape(socksPort)}"${socksEnabled ? ' required' : ''}></label>
          </div>
          <p class="hint">更改配置可能短暂断开使用此代理的连接。若修改端口，记得更新接入应用。</p>
          <p id="routing-error" class="form-error" role="alert" hidden></p>
          <div class="button-row"><button type="submit" class="button primary" data-busy-lock${model.busy ? ' disabled' : ''}>保存分流设置</button></div>
        </form>
      </section>
      <section class="card card-pad help-card" aria-labelledby="connect-heading">
        <h2 id="connect-heading">接入容器内应用</h2>
        <p class="hint">分流规则只影响显式使用此入口的客户端。应用要与代理在同一个容器内运行，或共享它的网络命名空间。</p>
        <div class="form-section help-card">
          <h3>HTTP 代理</h3>
          <div class="inline-code"><code>${escape(address)}</code>${button('复制', 'copy-proxy', {kind: 'sm', glyph: 'copy', label: '复制 HTTP 代理地址', disabled: !model.status.proxyAddress})}</div>
          <p class="hint">把上面的地址填入应用的 HTTP 代理设置。若应用读取进程环境变量，启动前可设置如下。</p>
          <pre class="proxy-env"><code>export HTTP_PROXY=${escape(address)}
export HTTPS_PROXY=${escape(address)}</code></pre>
        </div>
        <div class="form-section help-card">
          <h3>SOCKS5 代理</h3>
          ${socksAddress
            ? `<div class="inline-code"><code>${escape(socksAddress)}</code>${button('复制', 'copy-socks', {kind: 'sm', glyph: 'copy', label: '复制 SOCKS5 代理地址'})}</div>
              <p class="hint">在支持 SOCKS5 的应用中选择 SOCKS5，再填写对应主机和端口。</p>`
            : '<p class="hint">应用支持 SOCKS5 时，可到「分流设置」启用此入口。</p>'}
        </div>
        <p class="hint">配置后，在「代理节点」实测当前入口，再用应用发出一次请求确认接入。</p>
        <details class="connect-example"><summary>DeepSeek Harness 接入示例</summary>
          <p class="hint">DeepSeek Harness 可使用上面的 HTTP 代理地址。已有专用 HTTP 转接的部署，可以只把所需域名的出站指向此入口。保存后新建一轮对话，验证请求与流式回复。</p>
        </details>
      </section>
    </div>`
}

export function importView(mode) {
  const uri = mode === 'uri'
  return `<label class="field"><span>${uri ? '分享链接' : 'Xray 出站 JSON'}</span>
    <textarea name="text" class="mono" required spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" maxlength="1048576" placeholder="${uri ? '每行一个节点分享链接' : '粘贴出站对象、数组或含 outbounds 的配置'}"></textarea>
  </label><p class="hint">提交后，节点凭据保存在此应用的私有目录。</p>`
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
    ${button('', 'close-dialog', {kind: 'sm icon-only', glyph: 'close', label: '关闭', disabled})}
  </header>
  <div class="dialog-body ${rootClass}">
    ${submit ? `<form id="dialog-form" class="form" autocomplete="off">${content}
      <p id="dialog-error" class="form-error" role="alert" hidden></p>
      <p id="dialog-busy" class="busy" role="status" hidden></p>
    </form>` : content}
  </div>
  <footer class="dialog-footer">
    ${button(submit ? '取消' : '关闭', 'close-dialog', {disabled})}
    ${submit ? `<button type="submit" class="button ${danger ? 'danger' : 'primary'}" form="dialog-form"${disabled ? ' disabled' : ''}>${escape(submit)}</button>` : ''}
  </footer>`
}
