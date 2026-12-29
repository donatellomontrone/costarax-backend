const test = require('node:test')
const assert = require('node:assert/strict')

let failedTable = null
const db = {
  from(table) {
    const query = {
      select() { return this },
      order() { return this },
      limit() { return this },
      in() { return this },
      then(resolve, reject) {
        const data = table === 'payment_events' ? [{ id: 'event-1', payload: {} }]
          : table === 'subscriptions' ? [{ supplier_id: 'supplier-1', status: 'active' }]
          : [{ id: 'supplier-1', name: 'Supplier' }]
        return Promise.resolve({ data, error: failedTable === table ? { message: `${table} unavailable` } : null }).then(resolve, reject)
      },
    }
    return query
  },
}
const filename = require.resolve('../lib/supabase-admin')
require.cache[filename] = { id: filename, filename, loaded: true, exports: {
  supabaseAdmin: db,
  requireAdmin: async () => ({ user: { id: 'admin-1' }, profile: { role: 'admin' } }),
} }
const handler = require('../lib/admin-routes/payments')

for (const table of ['payment_events', 'subscriptions', 'suppliers']) {
  test(`admin Payments returns an error when ${table} query fails`, async () => {
    failedTable = table
    const res = { status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
    await handler({ method: 'GET' }, res)
    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.body, { error: `${table} unavailable` })
  })
}
