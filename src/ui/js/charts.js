export function bytes(value) {
  if (!Number.isFinite(value) || value < 0) return '—'
  let unit = 0
  while (value >= 1024 && unit < 4) {
    value /= 1024
    unit++
  }
  return value.toLocaleString('zh-CN', {maximumFractionDigits: unit > 0 ? 2 : 0}) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit]
}

export function rate(value) {
  return Number.isFinite(value) && value >= 0 ? bytes(value) + '/s' : '—'
}

export function duration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor(seconds / 3600) % 24
  const minutes = Math.floor(seconds / 60) % 60
  if (days) return days + ' 天 ' + hours + ' 小时'
  if (hours) return hours + ' 小时 ' + minutes + ' 分'
  if (minutes) return minutes + ' 分 ' + (Math.floor(seconds) % 60) + ' 秒'
  return Math.floor(seconds) + ' 秒'
}

export function chart(data, compact = false) {
  if (!data?.available) return ''
  const width = compact ? 180 : 600
  const height = compact ? 34 : 96
  const samples = (Array.isArray(data.samples) ? data.samples : []).slice(-30)
  const validRate = value => Number.isFinite(value) && value > 0 ? value : 0
  const maximum = Math.max(1,...samples.flatMap(point => [validRate(point.uplink),validRate(point.downlink)]))
  const points = key => samples.map((point,index) => {
    const x = width * (30 - samples.length + index) / 29
    const y = height - 4 - validRate(point[key]) / maximum * (height - 8)
    return x.toFixed(1) + ',' + y.toFixed(1)
  })
  const down = points('downlink')
  const up = points('uplink')
  const grid = compact ? '' : [0, .25, .5, .75, 1].map(ratio =>
    `<line class="chart-grid" x1="0" x2="${width}" y1="${ratio * height}" y2="${ratio * height}"/>`).join('')
  const fill = down.length > 1 && !compact
    ? `<polygon class="chart-fill" points="${down[0].split(',')[0]},${height} ${down.join(' ')} ${width},${height}"/>`
    : ''
  return `<svg class="${compact ? 'speed-svg' : 'chart-svg'}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
    ${grid}${fill}<polyline class="chart-line chart-dn" fill="none" stroke-width="2.1" points="${down.join(' ')}"/>
    <polyline class="chart-line chart-up" fill="none" stroke-width="1.8" points="${up.join(' ')}"/>
  </svg>`
}
