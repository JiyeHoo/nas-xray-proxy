import { open } from 'node:fs/promises'
import { BlockList, isIP } from 'node:net'
import { join } from 'node:path'

const maximumAssetSize = 128 * 1024 * 1024

function varint(bytes, offset) {
  let value = 0
  for (let index = 0; index < 10 && offset + index < bytes.length; index++) {
    const byte = bytes[offset + index]
    value += (byte & 127) * 2 ** (index * 7)
    if (byte < 128) return [value, offset + index + 1]
  }
  throw new Error('Invalid Geo protobuf varint')
}

// The pinned Xray assets use GeoSiteList and GeoIPList from
// XTLS/Xray-core/common/geodata/geodat.proto. Skip unused attributes.
function* fields(bytes) {
  let offset = 0
  while (offset < bytes.length) {
    const [key, start] = varint(bytes, offset)
    const number = Math.floor(key / 8)
    const wire = key % 8
    if (wire === 0) {
      const [value, next] = varint(bytes, start)
      yield [number, value]
      offset = next
      continue
    }
    if (wire === 2) {
      const [length, data] = varint(bytes, start)
      const next = data + length
      if (next > bytes.length) throw new Error('Truncated Geo protobuf')
      yield [number, bytes.subarray(data, next)]
      offset = next
      continue
    }
    if (wire === 1 || wire === 5) {
      offset = start + (wire === 1 ? 8 : 4)
      if (offset <= bytes.length) continue
    }
    throw new Error('Invalid Geo protobuf field')
  }
}

function categoryRecords(data, wanted) {
  const categories = new Map()
  for (const [number, entry] of fields(data)) {
    if (number !== 1 || !Buffer.isBuffer(entry)) continue
    const decoded = [...fields(entry)]
    const name = decoded.find(([key]) => key === 1)?.[1]?.toString().toLowerCase()
    if (wanted.includes(name)) {
      categories.set(name, decoded.filter(([key]) => key === 2).map(([, record]) => record))
    }
  }
  return categories
}

function ipRanges(records) {
  const list = new BlockList()
  for (const record of records) {
    const entry = new Map(fields(record))
    const bytes = entry.get(1)
    if (bytes?.length === 4) {
      list.addSubnet([...bytes].join('.'), entry.get(2) ?? 0, 'ipv4')
    } else if (bytes?.length === 16) {
      const address = Array.from({ length: 8 }, (_, index) => bytes.readUInt16BE(index * 2).toString(16)).join(':')
      list.addSubnet(address, entry.get(2) ?? 0, 'ipv6')
    }
  }
  return ip => {
    const family = isIP(ip)
    return family !== 0 && list.check(ip, 'ipv' + family)
  }
}

function domainMatcher(records) {
  const exact = new Set()
  const suffix = new Set()
  const substrings = []
  const patterns = []
  let hasRegexGaps = false
  for (const record of records) {
    const entry = new Map(fields(record))
    const value = entry.get(2)?.toString()
    if (!value) continue
    switch (entry.get(1) ?? 0) {
      case 0: substrings.push(value); break
      case 1:
        try {
          // Go supports a standalone case-insensitivity prefix. Other Go-only
          // expressions are marked as incomplete if JS cannot represent them.
          const ignoreCase = value.startsWith('(?i)')
          patterns.push(new RegExp(ignoreCase ? value.slice(4) : value, ignoreCase ? 'i' : ''))
        } catch { hasRegexGaps = true }
        break
      case 2: suffix.add(value); break
      case 3: exact.add(value); break
    }
  }
  function isChinaDomain(host) {
    if (isIP(host)) return false
    if (exact.has(host)) return true
    let fragment = host
    while (fragment) {
      if (suffix.has(fragment)) return true
      const dot = fragment.indexOf('.')
      if (dot === -1) break
      fragment = fragment.slice(dot + 1)
    }
    return substrings.some(value => host.includes(value)) || patterns.some(pattern => pattern.test(host))
  }
  return { isChinaDomain, hasRegexGaps }
}

async function readAsset(directory, name) {
  const file = await open(join(directory, name), 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size === 0 || info.size > maximumAssetSize) throw new Error('Invalid Xray Geo asset')
    return await file.readFile()
  } finally { await file.close() }
}

export async function loadGeoMatcher(directory) {
  const [sites, ips] = await Promise.all([readAsset(directory, 'geosite.dat'), readAsset(directory, 'geoip.dat')])
  const domains = categoryRecords(sites, ['cn']).get('cn')
  const ipCategories = categoryRecords(ips, ['cn', 'in-cn', 'private'])
  const china = ipCategories.get('cn') ?? ipCategories.get('in-cn')
  const local = ipCategories.get('private')
  if (!domains?.length || !china?.length || !local?.length) throw new Error('Missing Xray Geo categories')
  return { ...domainMatcher(domains), isPrivate: ipRanges(local), isChinaIp: ipRanges(china) }
}

const privateAddresses = new BlockList()
for (const [address, prefix] of [['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16]]) privateAddresses.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) privateAddresses.addSubnet(address, prefix, 'ipv6')
const mainlandExamples = ['cn', 'bilibili.com', 'baidu.com', 'qq.com', 'taobao.com', 'jd.com', '163.com']
export const fallbackGeo = Object.freeze({
  isPrivate: ip => Boolean(isIP(ip)) && privateAddresses.check(ip, 'ipv' + isIP(ip)),
  isChinaIp: () => false,
  isChinaDomain: host => mainlandExamples.some(domain => host === domain || host.endsWith('.' + domain)),
})
