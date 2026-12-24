// Shared by the fixed loopback service and the panel. Pairing material lives
// only for the lifetime of this service. No account or T3 credential is used.
const utf8 = new TextEncoder()
export const maxPacket = 4 * 1024 * 1024
// Older clients cannot enforce expiry, masks or recipient-only projections.
export const endpoint = '/bot/v2/archive'

export async function archiveScope({ environmentId, projectId, root }) {
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(root)
  const path = (windows ? root.replaceAll('\\', '/').toLowerCase() : root).replace(/\/+$/, '')
  const input = JSON.stringify([environmentId, projectId, path])
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(input)))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

async function importPairingKey(secret) {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error('连接码不正确。')
  const key = Uint8Array.from(secret.match(/../g), pair => Number.parseInt(pair, 16))
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export async function seal(secret, purpose, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const bytes = utf8.encode(JSON.stringify(payload))
  if (bytes.length + 28 > maxPacket) throw Error('档案过大，请先精简资料。')
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
    additionalData: utf8.encode(purpose) }, await importPairingKey(secret), bytes)
  const packet = new Uint8Array(encrypted.byteLength + iv.length)
  packet.set(iv)
  packet.set(new Uint8Array(encrypted), iv.length)
  return packet
}

export async function unseal(secret, purpose, packet) {
  if (packet.length < 28 || packet.length > maxPacket) throw Error('无效的档案请求。')
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packet.slice(0, 12),
    additionalData: utf8.encode(purpose) }, await importPairingKey(secret), packet.slice(12))
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain))
}
