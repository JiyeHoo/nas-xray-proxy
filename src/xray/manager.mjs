import { execFile, fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { assertProxyPorts, availableInternalPort, compileProbeXray, compileXray, evaluateDomainRule, loopback } from './compiler.mjs'
import { loadGeoMatcher } from './geo.mjs'
import { createTrafficSampler, trafficSnapshot } from './stats.mjs'

const runFile = promisify(execFile)
const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url))
const timeouts = { preflight: 5000, ready: 5000, stop: 3000 }
const probeSessionTimeout = 120_000

function problem(status, code, message) {
  return Object.assign(new Error(message), { status, statusCode: status, code })
}

function requireEnabled(state) {
  if (state.proxyEnabled === false) throw problem(409, 'PROXY_DISABLED', '请先开启代理服务。')
}

function running(record) {
  return record?.spawned && record.child.exitCode === null && record.child.signalCode === null && !record.failed
}

function canConnect(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: loopback, port })
    function finish(connected) {
      socket.destroy()
      resolve(connected)
    }
    socket.once('error', () => finish(false))
    socket.once('connect', () => finish(true))
    socket.setTimeout(300, () => finish(false))
  })
}

function availablePort(port) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen({ host: loopback, port, exclusive: true }, () => {
      const assigned = server.address().port
      server.close(error => {
        if (error) reject(error)
        else resolve(assigned)
      })
    })
  })
}

async function flushDirectory(path) {
  const dir = await open(path, 'r')
  try {
    await dir.sync()
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP'].includes(error.code)) throw error
  } finally {
    await dir.close()
  }
}

async function writeCandidate(home, config) {
  const path = join(home, '.xray-' + randomBytes(12).toString('hex') + '.json')
  const file = await open(path, 'wx', 0o600)
  try {
    try {
      await file.writeFile(JSON.stringify(config, null, 2) + '\n')
      await file.sync()
    } finally {
      await file.close()
    }
  } catch (error) {
    await rm(path, { force: true })
    throw error
  }
  return path
}

export function createXrayManager({ binary, home, managementPort }) {
  const command = resolve(binary)
  const directory = resolve(home)
  const configPath = join(directory, 'xray.config.json')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:PATH|LANG|TZ|TMPDIR|LC_[A-Z_]+)$/.test(name)))
  env.HOME = directory
  env.XRAY_LOCATION_ASSET = dirname(command)
  try { env.XRAY_LOCATION_ASSET = dirname(realpathSync(command)) }
  catch { /* Preflight reports an unavailable binary if it cannot run. */ }
  const log = []
  let record = null
  let probeSession
  let closing = false
  let version = null
  let geoMatcher
  let tail = Promise.resolve()

  function addLog(message) {
    log.push(new Date().toISOString() + ' ' + message)
    if (log.length > 100) log.shift()
  }

  function sequential(action) {
    const result = tail.then(action)
    tail = result.catch(() => {})
    return result
  }

  function status() {
    return { running: Boolean(record?.ready && running(record)), version }
  }

  function uptime(current) {
    return current?.startedAt === undefined ? 0 : Math.max(0, Math.floor((Date.now() - current.startedAt) / 1000))
  }

  function trafficStatus() {
    return status().running ? { uptimeSec: uptime(record), statsSupported: record.traffic.supported() }
      : { uptimeSec: 0, statsSupported: false }
  }

  async function traffic() {
    const current = record
    if (!status().running) return trafficSnapshot()
    const snapshot = await current.traffic.sample()
    return record === current && status().running ? { ...snapshot, running: true, uptimeSec: uptime(current) }
      : trafficSnapshot({ isRunning: status().running, uptimeSec: uptime(record) })
  }

  async function testRouting(state, input) {
    if (state.routing.mode !== 'bypass-cn') return evaluateDomainRule(state, input)
    geoMatcher ??= loadGeoMatcher(env.XRAY_LOCATION_ASSET).catch(() => undefined)
    return evaluateDomainRule(state, input, { geo: await geoMatcher })
  }

  function signal(child, name) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    try {
      process.kill(-child.pid, name)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }

  function terminateWorker(current) {
    if (!current) return
    if (current.stopping) return current.stopping
    current.ready = false
    signal(current.child, 'SIGTERM')
    const timer = setTimeout(() => signal(current.child, 'SIGKILL'), timeouts.stop)
    current.stopping = current.closed.finally(() => clearTimeout(timer))
    return current.stopping
  }

  async function terminate() {
    const current = record
    await terminateWorker(current)
    if (record === current) record = null
  }

  async function checkPorts(state, verifyAvailable) {
    try {
      assertProxyPorts(state.routing, managementPort)
    } catch {
      throw problem(422, 'XRAY_INVALID_PORT', '代理端口无效、重复或属于系统保留端口')
    }
    const ports = [state.routing.proxyPort]
    if (state.routing.socksEnabled) ports.push(state.routing.socksPort)
    if (!verifyAvailable) return ports
    const owned = running(record) ? record.ports : []
    for (const port of ports) {
      if (owned.includes(port)) continue
      try {
        await availablePort(port)
      } catch {
        throw problem(409, 'XRAY_PORT_UNAVAILABLE', '回环端口 ' + port + ' 无法绑定')
      }
    }
    return ports
  }

  async function prepare(state, { verifyAvailable = true } = {}) {
    const ports = await checkPorts(state, verifyAvailable)
    const excluded = [state.routing.proxyPort, state.routing.socksPort, managementPort]
    async function internalPort() {
      let port
      if (verifyAvailable) {
        do { port = await availablePort(0) } while (!availableInternalPort(port, excluded))
      } else {
        // A config-only preflight validates listeners without opening any sockets.
        port = 49152
        while (!availableInternalPort(port, excluded)) port++
      }
      excluded.push(port)
      ports.push(port)
      return port
    }
    let endpoint = null
    if (state.nodes.length) {
      endpoint = { host: loopback, port: await internalPort(), secret: randomBytes(32).toString('base64url') }
    }
    const statsPort = await internalPort()

    let config
    try {
      config = compileXray(state, { probePort: endpoint?.port, probeSecret: endpoint?.secret, statsPort, managementPort })
    } catch (error) {
      throw problem(422, 'XRAY_INVALID_CONFIG', error.message)
    }
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = await writeCandidate(directory, config)
    try {
      await preflight(path)
    } catch (error) {
      await rm(path, { force: true })
      addLog('Xray 配置校验失败')
      throw error
    }
    if (verifyAvailable && version === null) {
      try {
        const { stdout } = await runFile(command, ['version'], {
          env, cwd: directory, timeout: 1500, maxBuffer: 8 * 1024, killSignal: 'SIGKILL',
        })
        version = /^Xray (\d+\.\d+\.\d+[a-z\d.-]*)/mi.exec(stdout)?.[1] ?? null
      } catch { /* The version is ancillary to starting the validated process. */ }
    }
    return { path, ports, endpoint, statsPort }
  }

  async function preflight(path, source, signal) {
    try {
      const execution = runFile(command, ['run', '-test', '-c', path], {
        env, cwd: directory, signal, timeout: timeouts.preflight, maxBuffer: 128 * 1024, killSignal: 'SIGKILL',
      })
      if (source !== undefined) {
        execution.child.stdin.on('error', () => {})
        execution.child.stdin.end(source)
      }
      await execution
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (error.code === 'ENOENT' || error.code === 'EACCES') {
        throw problem(503, 'XRAY_BINARY_UNAVAILABLE', '无法执行随应用安装的 Xray 内核')
      }
      throw problem(422, 'XRAY_CONFIG_REJECTED', error.killed ? 'Xray 配置校验超时' : 'Xray 内核拒绝候选配置')
    }
  }

  function launch(ports, { path, config }) {
    const child = fork(worker, [], {
      detached: true, cwd: directory, env, execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const current = { child, ports }
    current.closed = new Promise(resolve => child.once('close', resolve))
    child.on('message', event => {
      if (event === 'spawned') current.spawned = true
      if (event === 'failed' || event === 'stopped') current.failed = true
    })
    child.once('error', () => { current.failed = true })
    child.once('exit', (code, signal) => {
      if (signal && child.pid) {
        // A killed worker cannot reap Xray, which may still hold the group.
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          if (error.code !== 'ESRCH') addLog('独立 Xray 进程组清理失败')
        }
      }
      if (current === record && current.ready && !current.stopping) addLog('独立 Xray 进程已退出')
      current.ready = false
    })
    child.send({ binary: command, path, config }, error => {
      if (error) current.failed = true
    })
    return current
  }

  async function awaitReady(current, signal) {
    const { child } = current
    const deadline = Date.now() + timeouts.ready
    while (Date.now() < deadline && !current.failed && child.exitCode === null && child.signalCode === null) {
      signal?.throwIfAborted()
      if (running(current) && (await Promise.all(current.ports.map(canConnect))).every(Boolean)) {
        await delay(80)
        signal?.throwIfAborted()
        if (running(current)) return true
      }
      await delay(40)
    }
    signal?.throwIfAborted()
    return false
  }

  async function activate(prepared) {
    await terminate()
    await rename(prepared.path, configPath)
    await flushDirectory(dirname(configPath))
    const current = launch(prepared.ports, { path: configPath })
    current.endpoint = prepared.endpoint
    current.traffic = createTrafficSampler({ command, port: prepared.statsPort, env, cwd: directory })
    record = current
    if (await awaitReady(current)) {
      current.ready = true
      current.startedAt = Date.now()
      addLog('独立 Xray 已启动，HTTP 端口 ' + current.ports[0])
      return
    }
    await terminate()
    addLog('独立 Xray 未通过就绪检查')
    throw problem(502, 'XRAY_START_FAILED', '独立 Xray 未通过回环端口就绪检查')
  }

  async function switchTo(state) {
    requireEnabled(state)
    const prepared = await prepare(state)
    try {
      await activate(prepared)
    } finally {
      await rm(prepared.path, { force: true })
    }
  }

  function start(state) {
    return sequential(async () => {
      if (!status().running) await switchTo(state)
      return status()
    })
  }

  function validate(state) {
    return sequential(async () => {
      const prepared = await prepare(state, { verifyAvailable: false })
      await rm(prepared.path, { force: true })
    })
  }

  function apply(candidate, previous, persist) {
    return sequential(async () => {
      requireEnabled(candidate)
      const prepared = await prepare(candidate)
      try {
        await activate(prepared)
        await persist(candidate)
        return status()
      } catch {
        addLog('候选配置未提交，正在恢复上一份配置')
        try {
          await terminate()
          await switchTo(previous)
        } catch {
          addLog('上一份配置启动失败')
          throw problem(502, 'XRAY_ROLLBACK_FAILED', '候选配置未提交，上一份配置也未能启动')
        }
        throw problem(502, 'XRAY_ROLLED_BACK', '候选配置未提交，已恢复上一份配置')
      } finally {
        await rm(prepared.path, { force: true })
      }
    })
  }

  function restart(state) {
    return sequential(async () => {
      await switchTo(state)
      return status()
    })
  }

  function stop() {
    return sequential(async () => {
      if (status().running) addLog('独立 Xray 已停止')
      await terminate()
      return status()
    })
  }

  function probeEndpoint() {
    return status().running && record.endpoint ? { ...record.endpoint } : null
  }

  function withProbeEndpoint(nodes, callback, { excludePorts = [] } = {}) {
    if (closing) throw problem(503, 'PROBE_UNAVAILABLE', '应用正在停止。')
    if (probeSession) throw problem(409, 'PROBE_IN_PROGRESS', '已有一次连通性检测正在运行。')
    const session = new AbortController()
    const { signal } = session
    const ended = problem(503, 'PROBE_UNAVAILABLE', '单次节点测速已结束。')
    const timeout = setTimeout(() => session.abort(ended), probeSessionTimeout)
    let current

    async function runProbe() {
      try {
        const excluded = [...excludePorts, managementPort]
        let port
        do { port = await availablePort(0) } while (!availableInternalPort(port, excluded))
        signal.throwIfAborted()
        const endpoint = { host: loopback, port, secret: randomBytes(32).toString('base64url') }
        let config
        try {
          config = JSON.stringify(compileProbeXray(nodes, { probePort: port, probeSecret: endpoint.secret, excludePorts: excluded }))
        } catch (error) {
          throw problem(422, 'XRAY_INVALID_CONFIG', error.message)
        }
        await preflight('stdin:', config, signal)
        signal.throwIfAborted()
        current = launch([port], { path: 'stdin:', config })
        if (!await awaitReady(current, signal)) throw ended

        const disconnected = () => session.abort(ended)
        let interrupt
        current.child.once('exit', disconnected)
        current.child.once('error', disconnected)
        try {
          const interrupted = new Promise((_, reject) => {
            interrupt = () => reject(signal.reason)
            signal.addEventListener('abort', interrupt, { once: true })
          })
          signal.throwIfAborted()
          const result = await Promise.race([
            Promise.resolve().then(() => callback(endpoint, signal)),
            interrupted,
          ])
          signal.throwIfAborted()
          if (!running(current)) {
            session.abort(ended)
            throw ended
          }
          return result
        } finally {
          signal.removeEventListener('abort', interrupt)
          current.child.removeListener('exit', disconnected)
          current.child.removeListener('error', disconnected)
        }
      } finally {
        clearTimeout(timeout)
        try { await terminateWorker(current) }
        finally { probeSession = undefined }
      }
    }

    const result = runProbe()
    probeSession = { result, cancel: () => session.abort(ended) }
    return result
  }

  async function close() {
    closing = true
    const session = probeSession
    session?.cancel()
    await Promise.all([stop(), session?.result.catch(() => {})])
  }

  return { start, validate, apply, restart, stop, close, status, probeEndpoint, withProbeEndpoint,
    traffic, trafficStatus, evaluateDomainRule: testRouting, logs: () => [...log] }
}
