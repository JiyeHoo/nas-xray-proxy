import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const runFile = promisify(execFile)
const counterName = /^inbound>>>proxy-(?:http|socks)>>>traffic>>>(uplink|downlink)$/
const maxPoints = 60

export function readTrafficCounters(stdout) {
  const result = JSON.parse(stdout)
  const stats = result?.stat ?? []
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(stats)) throw new Error('Invalid Xray stats response')
  const totals = { uplink: 0, downlink: 0 }
  for (const entry of stats) {
    const direction = counterName.exec(entry?.name)?.[1]
    if (!direction) continue
    const value = entry.value ?? 0
    if (!((typeof value === 'string' && /^\d+$/.test(value)) ||
        (typeof value === 'number' && Number.isInteger(value) && value >= 0))) throw new Error('Invalid Xray byte counter')
    totals[direction] = Math.min(Number.MAX_SAFE_INTEGER, totals[direction] + Number(value))
  }
  return { totalUpBytes: totals.uplink, totalDownBytes: totals.downlink }
}

export function trafficSnapshot({ isRunning = false, uptimeSec = 0, supported = false } = {}) {
  return { supported, running: isRunning, uptimeSec, upBps: 0, downBps: 0, totalUpBytes: 0, totalDownBytes: 0, series: [] }
}

export function createTrafficSampler({ command, port, env, cwd, run = runFile, now = Date.now, sampleIntervalMs = 2000 }) {
  let lastAttempt = -Infinity
  let lastSample = null
  let current = trafficSnapshot()
  let pending
  const series = []

  function snapshot() {
    return { ...current, series: series.map(point => ({ ...point })) }
  }

  async function query(ts) {
    try {
      const { stdout } = await run(command, ['api', 'statsquery', '--server=127.0.0.1:' + port, '-pattern', 'inbound>>>'], {
        env, cwd, timeout: 1500, maxBuffer: 32768, killSignal: 'SIGKILL',
      })
      const counters = readTrafficCounters(stdout)
      const deltaUp = counters.totalUpBytes - (lastSample?.totalUpBytes ?? counters.totalUpBytes)
      const deltaDown = counters.totalDownBytes - (lastSample?.totalDownBytes ?? counters.totalDownBytes)
      const seconds = lastSample ? (ts - lastSample.ts) / 1000 : 0
      const reset = deltaUp < 0 || deltaDown < 0
      const canMeasure = seconds > 0 && seconds <= 15 && !reset
      const upBps = canMeasure ? Math.round(deltaUp / seconds) : 0
      const downBps = canMeasure ? Math.round(deltaDown / seconds) : 0
      lastSample = { ts, ...counters }
      series.push({ ts, upBps, downBps })
      if (series.length > maxPoints) series.shift()
      current = { ...current, supported: true, upBps, downBps, ...counters }
    } catch {
      current = { ...current, supported: false, upBps: 0, downBps: 0 }
    }
    return snapshot()
  }

  function sample() {
    if (pending) return pending
    const ts = now()
    const elapsed = ts - lastAttempt
    if (elapsed >= 0 && elapsed < sampleIntervalMs) return Promise.resolve(snapshot())
    lastAttempt = ts
    pending = query(ts).finally(() => { pending = undefined })
    return pending
  }

  return { sample, supported: () => current.supported }
}
