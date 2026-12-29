const crypto = require('crypto')

const MAX_AGE_MS = 60 * 60 * 1000

function key() {
  const secret = process.env.ACCESS_REQUEST_UPLOAD_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret || secret.length < 32) throw new Error('Access request upload signing secret is missing')
  return secret
}

function sign(data) {
  return crypto.createHmac('sha256', key()).update(data).digest('base64url')
}

function createUploadToken(requestId, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ id: requestId, exp: now + MAX_AGE_MS })).toString('base64url')
  return `${payload}.${sign(payload)}`
}

function verifyUploadToken(token, requestId, now = Date.now()) {
  if (typeof token !== 'string' || typeof requestId !== 'string') return false
  const parts = token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false
  const expected = Buffer.from(sign(parts[0]))
  const actual = Buffer.from(parts[1])
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    return payload.id === requestId && Number.isSafeInteger(payload.exp) && payload.exp > now && payload.exp <= now + MAX_AGE_MS
  } catch (_) { return false }
}

module.exports = { createUploadToken, verifyUploadToken }
