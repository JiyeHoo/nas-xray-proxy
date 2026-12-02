export function publicName(name) {
  return typeof name === 'string' ? name.trim().replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 80)
    .replace(/\b(?:https?|ss|vmess|vless|trojan):\/\/\S+/gi, '[已隐藏]')
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '[已隐藏]') : ''
}

export function publicAddress(address) {
  if (typeof address !== 'string' || address.length < 7) return '••••'
  return address.slice(0, 2) + '••••' + address.slice(-2)
}
