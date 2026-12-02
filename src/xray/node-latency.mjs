import { lookup as lookupDns } from 'node:dns/promises'
import { connect as connectTcp, isIP } from 'node:net'
import { performance } from 'node:perf_hooks'
import { outboundToFields } from '../parsers/node.mjs'

const concurrency = 5

function failure(nodeId, reason) {
  return { nodeId, status: 'error', latencyMs: null, reason }
}

async function resolveAddress(host, lookup, signal) {
  signal.throwIfAborted()
  let abort
  try {
    const aborted = new Promise((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })
    const addresses = await Promise.race([lookup(host, { all: true, order: 'verbatim' }), aborted])
    signal.throwIfAborted()
    const usable = addresses.filter(({ address, family }) => family !== 0 && family === isIP(address))
    if (!usable.length) throw new Error('No TCP address')
    return usable
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function connectLatency(host, port, addresses, connect, now, signal) {
  signal.throwIfAborted()
  const started = now()
  return new Promise((resolve, reject) => {
    const options = { host, port, autoSelectFamily: true }
    if (addresses) {
      // Use the same DNS answers across the IPv4/IPv6 connection attempts.
      options.lookup = (_hostname, { all }, callback) => {
        if (all) callback(null, addresses)
        else callback(null, addresses[0].address, addresses[0].family)
      }
    }
    const socket = connect(options)
    let latencyMs
    const abort = () => socket.destroy()
    socket.once('connect', () => {
      latencyMs = Math.max(0, Math.round(now() - started))
      socket.destroy()
    })
    socket.once('error', () => socket.destroy())
    socket.once('close', () => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason)
      else resolve(latencyMs)
    })
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

export function createNodeLatencyMeasurer({
  lookup = lookupDns, connect = connectTcp, now = () => performance.now(), timeoutMs = 5000,
} = {}) {
  async function measure(node, cancellation) {
    const nodeId = node?.id
    let endpoint
    try {
      endpoint = outboundToFields(node.outbound)
    } catch {
      return failure(nodeId, '节点服务地址或端口无效')
    }
    const { address, port } = endpoint
    if (typeof address !== 'string' || !address || !Number.isInteger(port) || port < 1 || port > 65535) {
      return failure(nodeId, '节点服务地址或端口无效')
    }

    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout
    let addresses
    let resolving = !isIP(address)
    try {
      if (resolving) addresses = await resolveAddress(address, lookup, signal)
      resolving = false
      const latencyMs = await connectLatency(address, port, addresses, connect, now, signal)
      return latencyMs === undefined ? failure(nodeId, '无法连接节点端口') : { nodeId, status: 'ok', latencyMs }
    } catch {
      if (timeout.aborted) return failure(nodeId, '连接超时')
      return failure(nodeId, resolving ? '节点服务地址无法解析' : '无法连接节点端口')
    }
  }

  return async (nodes, { signal } = {}) => {
    signal?.throwIfAborted()
    let next = 0
    const results = Array(nodes.length)
    const workers = Array.from({ length: Math.min(concurrency, nodes.length) }, async () => {
      while (next < nodes.length && !signal?.aborted) {
        const index = next++
        results[index] = await measure(nodes[index], signal)
      }
    })
    // Await the close events from every active connection before reporting cancellation.
    await Promise.all(workers)
    signal?.throwIfAborted()
    return results
  }
}

export const measureNodeLatency = createNodeLatencyMeasurer()
