import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import {
  fetchSubscription,
  outboundToFields,
  parseManual,
  parseUriList,
  parseXrayJson,
  validateSubscriptionUrl,
} from '../src/parsers/index.mjs'
import { parseSubscriptionUserinfo } from '../src/parsers/subscription.mjs'

const uuid = 'b1af87c8-bbcc-4330-908f-df9cc44a42ad'
const publicKey = 'A'.repeat(43)
const secret = 'example-only-secret'
const ss = `ss://aes-256-gcm:${secret}@ss.example.com:8388#SS`

test('imports Shadowsocks SIP002 user-info, legacy Base64, AEAD-2022 and IPv6', () => {
  const password = 'p:ss@word#test'
  const encoded = Buffer.from(`aes-256-gcm:${password}`).toString('base64url')
  const legacy = Buffer.from(`chacha20-ietf-poly1305:${password}@ss.example.com:443`).toString('base64')
  const key = Buffer.alloc(32, 11).toString('base64')
  const list = [
    `ss://${encoded}@[2001:db8::42]:8388#%E7%A4%BA%E4%BE%8B`,
    `ss://${legacy}#Legacy`,
    `ss://2022-blake3-aes-256-gcm:${encodeURIComponent(key)}@ss.example.com:8443#2022`,
    'ss://aes-256-gcm:example@host:443/?plugin=obfs-local#Unsupported',
  ]
  const { nodes, skipped } = parseUriList(list.join('\n'))
  assert.equal(skipped, 1)
  assert.deepEqual(nodes.map(({ name, outbound }) => [name, outbound.settings.servers[0]]), [
    ['示例', { address: '2001:db8::42', port: 8388, method: 'aes-256-gcm', password }],
    ['Legacy', { address: 'ss.example.com', port: 443, method: 'chacha20-ietf-poly1305', password }],
    ['2022', { address: 'ss.example.com', port: 8443, method: '2022-blake3-aes-256-gcm', password: key }],
  ])
})

test('imports VMess, Trojan and VLESS with stream settings', () => {
  const vmess = Buffer.from(JSON.stringify({
    v: '2', ps: 'VM', add: 'vm.example.com', port: '443', id: uuid, aid: '0', scy: 'aes-128-gcm',
    net: 'ws', type: 'none', host: 'cdn.example.com:8443', path: '/vm', tls: 'tls', sni: 'cdn.example.com',
  })).toString('base64')
  const text = [
    `vmess://${vmess}`,
    'trojan://abc%3Adef@trojan.example.com:443?security=tls&sni=proxy.example.com&fp=chrome&type=grpc&serviceName=proxy#TJ',
    `vless://${uuid}@vless.example.com:443?encryption=none&security=reality&sni=www.example.com&pbk=${publicKey}&sid=0a&type=xhttp&path=%2Fvl&mode=stream-up#VL`,
  ].join('\n')
  const { nodes, skipped } = parseUriList(text)
  assert.equal(skipped, 0)
  assert.deepEqual(nodes.map(({ name }) => name), ['VM', 'TJ', 'VL'])
  const [vm, trojan, vless] = nodes.map(({ outbound }) => outbound)
  assert.equal(vm.settings.vnext[0].users[0].security, 'aes-128-gcm')
  assert.deepEqual(vm.streamSettings.wsSettings, { path: '/vm', host: 'cdn.example.com:8443' })
  assert.equal(trojan.settings.servers[0].password, 'abc:def')
  assert.deepEqual(trojan.streamSettings.grpcSettings, { serviceName: 'proxy' })
  assert.deepEqual(vless.streamSettings.realitySettings, {
    serverName: 'www.example.com', publicKey, shortId: '0a', fingerprint: 'chrome',
  })
  assert.deepEqual(vless.streamSettings.xhttpSettings, { path: '/vl', mode: 'stream-up' })
})

test('decodes Base64 subscription and counts malformed or unavailable protocols', () => {
  const payload = Buffer.from(`# source\n${ss}\nwireguard://unsupported\ninvalid\n`).toString('base64url')
  const { nodes, skipped } = parseUriList(payload.match(/.{1,40}/gu).join('\n'))
  assert.equal(nodes.length, 1)
  assert.equal(skipped, 2)
})

test('imports Clash flow, block, nested maps and skips unsupported entries', () => {
  const yaml = `
port: 7890
proxies:
  - {name: "SS, \\"quoted\\"", type: ss, server: ss.example.com, port: 8388, cipher: aes-128-gcm, password: 'has # hash'}
  - name: 'Trojan: 香港'
    type: trojan
    server: trojan.example.com
    port: 443
    password: 'has ''quote'''
    network: ws
    sni: cdn.example.com
    ws-opts:
      path: "/proxy"
      headers:
        Host: cdn.example.com
    alpn:
      - http/1.1
  - {name: VL, type: vless, server: vless.example.com, port: 443, uuid: ${uuid},
     network: grpc, servername: cdn.example.com, grpc-opts: {grpc-service-name: vless},
     reality-opts: {public-key: "${publicKey}", short-id: '00aa'}}
  - {name: Unsupported, type: hysteria2, server: invalid}
proxy-groups:
  - name: ignored
`
  const { nodes, skipped } = parseUriList(yaml)
  assert.equal(skipped, 1)
  assert.deepEqual(nodes.map(({ name }) => name), ['SS, "quoted"', 'Trojan: 香港', 'VL'])
  assert.equal(nodes[0].outbound.settings.servers[0].password, 'has # hash')
  assert.equal(nodes[1].outbound.settings.servers[0].password, "has 'quote'")
  assert.deepEqual(nodes[1].outbound.streamSettings.wsSettings, { path: '/proxy', host: 'cdn.example.com' })
  assert.deepEqual(nodes[1].outbound.streamSettings.tlsSettings.alpn, ['http/1.1'])
  assert.equal(nodes[2].outbound.streamSettings.grpcSettings.serviceName, 'vless')
})

test('Clash malformed flow and native JSON errors omit input credentials', () => {
  for (const [parse, input] of [
    [parseUriList, 'proxies: [{"name": "' + secret + '} ]'],
    [parseXrayJson, '{"settings": "' + secret],
  ]) {
    assert.throws(() => parse(input), (error) => error.code === 'INVALID_IMPORT' && !error.message.includes(secret))
  }
})

test('native Xray import builds trusted outbounds from legacy and current settings', () => {
  const raw = {
    inbounds: [{ listen: '0.0.0.0', port: 1, protocol: 'http' }],
    outbounds: [
      { tag: 'direct', protocol: 'freedom' },
      { tag: 'reject', protocol: 'blackhole' },
      {
        tag: 'Old SS', protocol: 'shadowsocks', proxySettings: { tag: 'custom' }, sendThrough: '0.0.0.0',
        settings: { servers: [{ address: '192.168.1.4', port: 8388, password: secret, method: 'aes-256-gcm', email: 'irrelevant' }] },
        streamSettings: { network: 'tcp', sockopt: { dialerProxy: 'custom' }, customExecution: '/tmp/script' },
      },
      {
        tag: 'New VL', protocol: 'vless',
        settings: { address: 'edge.example.com', port: 443, id: uuid, flow: 'xtls-rprx-vision', encryption: 'none', reverse: { tag: 'custom' } },
        streamSettings: {
          network: 'raw', security: 'reality', sockopt: { dialerProxy: 'custom' },
          realitySettings: { serverName: 'cdn.example.com', shortId: 'abcd', password: publicKey, target: '/tmp/socket' },
        },
      },
    ],
  }
  const { nodes, skipped } = parseXrayJson(JSON.stringify(raw))
  assert.equal(skipped, 2)
  assert.deepEqual(nodes[0], {
    name: 'Old SS', outbound: {
      protocol: 'shadowsocks', settings: {
        servers: [{ address: '192.168.1.4', port: 8388, password: secret, method: 'aes-256-gcm' }],
      },
    },
  })
  assert.equal(nodes[1].outbound.settings.vnext[0].users[0].id, uuid)
  assert.deepEqual(Object.keys(nodes[1].outbound.streamSettings), ['network', 'security', 'realitySettings'])
  assert.deepEqual(nodes[1].outbound.streamSettings.realitySettings, {
    serverName: 'cdn.example.com', fingerprint: 'chrome', shortId: 'abcd', publicKey,
  })
  assert.equal(parseXrayJson(JSON.stringify(raw.outbounds[2])).nodes.length, 1)
  assert.equal(parseXrayJson(JSON.stringify([raw.outbounds[2]])).nodes.length, 1)
})

test('native custom certificate paths, unsafe cipher or malformed node fields are rejected', () => {
  const raw = [
    {
      protocol: 'trojan', settings: { address: 'trojan.example.com', port: 443, password: secret },
      streamSettings: { security: 'tls', tlsSettings: { certificates: [{ keyFile: '/tmp/key' }] } },
    },
    { protocol: 'shadowsocks', settings: { address: 'ss.example.com', port: 443, method: 'none', password: secret } },
    { protocol: 'vless', settings: { address: 'edge.example.com', port: '99999', id: uuid, encryption: 'none' } },
  ]
  assert.deepEqual(parseXrayJson(JSON.stringify(raw)), { nodes: [], skipped: 3 })
  assert.throws(() => parseManual({ protocol: 'trojan', address: 'https://attacker.example.com', port: 443, password: secret }),
    (error) => error.code === 'INVALID_IMPORT' && !error.message.includes(secret))
})

test('manual field projection preserves credential and transport on partial updates', () => {
  const initial = parseManual({
    protocol: 'vless', name: 'initial', address: 'edge.example.com', port: 8443, uuid,
    security: 'reality', transport: 'xhttp', sni: 'cdn.example.com', publicKey,
    shortId: 'a1b2', path: '/proxy', mode: 'packet-up',
  }).nodes[0]
  const fields = outboundToFields(initial.outbound)
  assert.equal(fields.uuid, uuid)
  assert.deepEqual(parseManual({ ...fields, name: 'renamed' }).nodes[0], {
    name: 'renamed', outbound: initial.outbound,
  })
})

test('subscription URL refuses invalid schemes, userinfo and nonpublic addresses', () => {
  const urls = [
    'http://server.example.com/sub', 'https://user:secret@server.example.com/sub', 'https://@example.com',
    'https:///example.com/sub', 'https://localhost.', 'https://nas.local/sub', 'https://service.home.arpa/sub',
    'https://127.0.0.1/sub', 'https://0x7f000001/sub', 'https://2130706433/sub', 'https://10.10.0.1/sub',
    'https://100.64.0.1/sub', 'https://169.254.169.254/sub', 'https://[::1]/sub',
    'https://[fc00::1]/sub', 'https://[fe80::1]/sub', 'https://[::ffff:127.0.0.1]/sub',
    'https://[::ffff:a9fe:a9fe]/sub', 'https://[64:ff9b::a9fe:a9fe]/sub',
  ]
  for (const url of urls) assert.throws(() => validateSubscriptionUrl(url), /HTTPS|公网/u)
  assert.equal(validateSubscriptionUrl('https://example.com/sub?token=example'),
    'https://example.com/sub?token=example')
  assert.equal(validateSubscriptionUrl('https://[2606:4700:4700::1111]/sub'),
    'https://[2606:4700:4700::1111]/sub')
})

function fakeRequests(pages, captured) {
  return (url, options, callback) => {
    const event = new EventEmitter()
    event.end = () => {
      options.lookup(url.hostname, { all: true }, (error, addresses) => {
        assert.ifError(error)
        captured.push({ hostname: url.hostname, addresses })
      })
      const page = pages.shift()
      const res = new PassThrough()
      res.statusCode = page.statusCode
      res.headers = page.headers || {}
      callback(res)
      res.end(page.body)
    }
    return event
  }
}

test('HTTPS subscription independently resolves and pins each redirect destination', async () => {
  const lookups = []
  const captured = []
  const result = await fetchSubscription('https://first.example.com/sub?token=fixture', {
    resolve: async (hostname, options) => {
      assert.equal(options.all, true)
      lookups.push(hostname)
      return hostname === 'first.example.com'
        ? [{ address: '2606:4700:4700::1111', family: 6 }, { address: '1.1.1.1', family: 4 }]
        : [{ address: '8.8.8.8', family: 4 }]
    },
    request: fakeRequests([
      { statusCode: 302, headers: { location: 'https://redirect.example.com/sub' } },
      { statusCode: 200, body: ss },
    ], captured),
  })
  assert.deepEqual(lookups, ['first.example.com', 'redirect.example.com'])
  assert.deepEqual(captured, [
    { hostname: 'first.example.com', addresses: [{ address: '1.1.1.1', family: 4 }] },
    { hostname: 'redirect.example.com', addresses: [{ address: '8.8.8.8', family: 4 }] },
  ])
  assert.equal(result.nodes.length, 1)
})

test('HTTPS subscription blocks private redirect literals and DNS answers including mixed public/private', async () => {
  for (const location of ['https://[::ffff:169.254.169.254]/private', 'https://private.example.com/sub']) {
    const captured = []
    await assert.rejects(fetchSubscription('https://first.example.com/sub', {
      resolve: async (hostname) => hostname === 'first.example.com'
        ? [{ address: '1.1.1.1', family: 4 }]
        : [{ address: '1.1.1.1', family: 4 }, { address: '192.168.0.20', family: 4 }],
      request: fakeRequests([{ statusCode: 302, headers: { location } }], captured),
    }), { code: 'SUBSCRIPTION_PRIVATE_ADDRESS' })
    assert.equal(captured.length, 1)
  }
})

test('subscription download checks declared and actual size and redacts low-level errors', async () => {
  for (const response of [
    { statusCode: 200, headers: { 'content-length': String(2 * 1024 * 1024 + 1) } },
    { statusCode: 200, body: Buffer.alloc(2 * 1024 * 1024 + 1) },
  ]) {
    await assert.rejects(fetchSubscription('https://1.1.1.1/sub', {
      request: fakeRequests([response], []),
    }), { code: 'SUBSCRIPTION_TOO_LARGE' })
  }
  await assert.rejects(fetchSubscription('https://first.example.com/sub?token=' + secret, {
    resolve: async () => { throw Object.assign(new Error(secret), { statusCode: 400 }) },
  }), (error) => error.code === 'SUBSCRIPTION_FETCH_FAILED' && !error.message.includes(secret))
})

test('subscription usage header accepts only complete safe integers and permits zero expiry', () => {
  assert.deepEqual(parseSubscriptionUserinfo('Upload=12; Download = 34; total=9007199254740991; expire=1798761600; extension=1;'), {
    upload: 12, download: 34, total: Number.MAX_SAFE_INTEGER, expire: 1798761600,
  })
  assert.deepEqual(parseSubscriptionUserinfo('upload=0; download=0; total=0; expire=0'), {
    upload: 0, download: 0, total: 0, expire: null,
  })
  for (const header of [
    null, undefined, {}, '', 'upload=1; download=2; total=3',
    'upload=-1; download=2; total=3; expire=0', 'upload=1.5; download=2; total=3; expire=0',
    'upload=1; download=2; total=9007199254740992; expire=0',
    'upload=1; download=2; total=3; expire=0; Upload=4',
    'upload=1; download=2; total=3; expire=0, upload=4',
  ]) assert.equal(parseSubscriptionUserinfo(header), null)
})

test('subscription download accepts usage metadata only from the final 200 response', async () => {
  const response = (statusCode, headers, body) => ({ statusCode, headers, body })
  const earlier = response(307, { location: 'https://8.8.8.8/second', 'subscription-userinfo': 'upload=900; download=900; total=900; expire=1' })
  for (const header of ['upload=10;download=20;total=100;expire=0', 'upload=-30', undefined]) {
    const result = await fetchSubscription('https://1.1.1.1/first', {
      request: fakeRequests([earlier, response(200, { 'Subscription-Userinfo': header }, ss)], []),
    })
    assert.equal(result.nodes.length, 1)
    assert.equal(result.skipped, 0)
    assert.deepEqual(result.userinfo, header?.includes('total=100') ? {
      upload: 10, download: 20, total: 100, expire: null,
    } : null)
  }
})
