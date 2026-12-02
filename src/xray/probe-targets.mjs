import { invalid } from '../errors.mjs'

export const probeTargets = Object.freeze({
  cloudflare: Object.freeze({ id: 'cloudflare', label: 'Cloudflare', host: 'www.cloudflare.com', path: '/cdn-cgi/trace' }),
  github: Object.freeze({ id: 'github', label: 'GitHub', host: 'github.com', path: '/' }),
  openai: Object.freeze({ id: 'openai', label: 'OpenAI', host: 'api.openai.com', path: '/v1/models' }),
})

export function resolveProbeTarget(id = 'openai') {
  if (typeof id !== 'string' || !Object.hasOwn(probeTargets, id)) throw invalid('请选择支持的测速目标。')
  return probeTargets[id]
}
