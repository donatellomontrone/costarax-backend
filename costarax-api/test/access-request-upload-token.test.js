const test = require('node:test')
const assert = require('node:assert/strict')
const { createUploadToken, verifyUploadToken } = require('../lib/access-request-upload-token')

test('upload token is limited to its request and lifetime', () => {
  const previous = process.env.ACCESS_REQUEST_UPLOAD_SECRET
  process.env.ACCESS_REQUEST_UPLOAD_SECRET = 'test-secret-with-at-least-thirty-two-characters'
  try {
    const issued = 1_000_000
    const token = createUploadToken('request-1', issued)
    assert.equal(verifyUploadToken(token, 'request-1', issued + 1000), true)
    assert.equal(verifyUploadToken(token, 'request-2', issued + 1000), false)
    assert.equal(verifyUploadToken(token, 'request-1', issued + 60 * 60 * 1000), false)
    assert.equal(verifyUploadToken(token + 'x', 'request-1', issued + 1000), false)
    assert.equal(verifyUploadToken('bad-token', 'request-1', issued + 1000), false)
  } finally {
    if (previous === undefined) delete process.env.ACCESS_REQUEST_UPLOAD_SECRET
    else process.env.ACCESS_REQUEST_UPLOAD_SECRET = previous
  }
})
