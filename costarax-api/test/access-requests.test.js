const test = require('node:test')
const assert = require('node:assert/strict')

const requests = []
const database = {
  from(table) {
    assert.equal(table, 'access_requests')
    return {
      async insert(row) {
        requests.push({ operation: 'insert', row })
        return { error: { code: '23505', message: 'duplicate key' } }
      },
      select() { throw new Error('duplicate request must not be read') },
      update() { throw new Error('duplicate request must not be updated') },
    }
  },
}

function mockDependency(path, exports) {
  require.cache[require.resolve(path)] = { id: require.resolve(path), filename: require.resolve(path), loaded: true, exports }
}

mockDependency('../lib/supabase-admin', { supabaseAdmin: database })
mockDependency('../lib/email', { sendEmail: () => { throw new Error('duplicate request must not email admin') }, accessRequestEmail: () => ({}) })
mockDependency('../lib/cors', { applyCors: () => false })
mockDependency('../lib/rate-limit', { enforce: async () => true, clientIp: () => '127.0.0.1' })
const handler = require('../api/access-requests')

test('duplicate email cannot overwrite or reveal an existing access request', async () => {
  const req = {
    method: 'POST',
    body: {
      requested_role: 'supplier',
      company_name: 'Attacker Controlled Company',
      business_type: 'Supplier / Distributor',
      contact_email: 'existing@example.com',
      tin: '111-222-333',
    },
  }
  const res = {
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
  }

  await handler(req, res)

  assert.equal(res.statusCode, 409)
  assert.deepEqual(res.body, { error: 'This email has already submitted a request' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].operation, 'insert')
  assert.equal(requests[0].row.contact_email, 'existing@example.com')
})
