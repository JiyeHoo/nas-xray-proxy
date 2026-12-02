import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = process.argv[2] || fileURLToPath(new URL('../dist/', import.meta.url))
const template = JSON.parse(readFileSync(new URL('../manifest.example.json', import.meta.url), 'utf8'))
const release = template.versions.find(item => item.version === template.defaultVersion)
if (!release) throw new Error('默认版本缺少发布配置')
for (const strategy of release.strategies) {
  const segments = new URL(strategy.url).pathname.split('/')
  const file = segments.at(-1)
  if (segments.at(-2) !== 'v' + release.version || !file.startsWith('xray-proxy-v' + release.version + '-')) {
    throw new Error('安装包地址与默认版本不一致')
  }
  const digest = readFileSync(join(directory, file + '.sha256'), 'utf8').trim().split(/\s+/, 1)[0]
  if (!/^[0-9a-f]{64}$/.test(digest) || /^0+$/.test(digest)) throw new Error('发布包缺少有效 SHA-256')
  strategy.sha256 = digest
}
writeFileSync(join(directory, 'manifest.json'), JSON.stringify(template, null, 2) + '\n')
