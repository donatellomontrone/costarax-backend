const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../api/quotes/[id]/[action].js'), 'utf8')

function runAction(action, initialStatus, { role = 'supplier', race = false, raceTo = 'confirmed' } = {}) {
  let status = initialStatus
  let writes = 0
  const supabaseAdmin = {
    from(table) {
      let updating = false
      let nextStatus
      const filters = []
      const query = {
        select() { return this },
        update(value) { updating = true; nextStatus = value.status; return this },
        eq(key, value) { filters.push([key, value]); return this },
        in(key, values) { filters.push([key, values]); return this },
        gte() { return this },
        limit() { return this },
        then(resolve) { resolve({ count: 0 }) },
        async maybeSingle() {
          if (table === 'businesses') return { data: { id: 'buyer-1' } }
          if (!updating) return { data: {
            buyer_business_id: 'buyer-1', supplier_id: 'supplier-1', status,
            businesses: {}, suppliers: {}
          } }
          if (race) status = raceTo
          const permitted = filters.every(([key, value]) => key !== 'status'
            || (Array.isArray(value) ? value.includes(status) : value === status))
          if (!permitted) return { data: null, error: null }
          status = nextStatus
          writes++
          return { data: { id: 'quote-1' }, error: null }
        }
      }
      return query
    }
  }
  const mocks = {
    '../../../lib/supabase-admin': { supabaseAdmin, requireAuth: async () => ({
      user: { id: 'user-1', email: 'buyer@example.com' }, profile: { role }
    }) },
    '../../../lib/email': { sendEmail: async () => {}, quoteRepliedEmail: () => ({}) },
    '../../../lib/notify': { notify: () => {} },
    '../../../lib/cors': { applyCors: () => false },
    '../../../lib/user-context': {
      resolveSupplierMembership: async () => ({ supplier_id: 'supplier-1' }),
      resolveBusinessMembership: async () => ({ business_id: 'buyer-1' })
    }
  }
  const module = { exports: {} }
  vm.runInNewContext(source, { module, exports: module.exports, require: id => mocks[id], console, Date })
  const req = { method: 'POST', query: { id: 'quote-1', action }, body: { reply: 'Available' } }
  const res = { statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this }
  }
  return module.exports(req, res).then(() => ({ statusCode: res.statusCode, status, writes }))
}

test('supplier can reply to a sent quote', async () => {
  assert.deepEqual(await runAction('reply', 'sent'), { statusCode: 200, status: 'replied', writes: 1 })
})

test('reply cannot reopen a confirmed order', async () => {
  assert.deepEqual(await runAction('reply', 'confirmed'), { statusCode: 409, status: 'confirmed', writes: 0 })
})

test('reply loses a race to confirmation without overwriting the order', async () => {
  assert.deepEqual(await runAction('reply', 'sent', { race: true }), { statusCode: 409, status: 'confirmed', writes: 0 })
})

test('buyer can cancel a sent quote', async () => {
  assert.deepEqual(await runAction('cancel', 'sent', { role: 'buyer' }), { statusCode: 200, status: 'cancelled', writes: 1 })
})

test('fulfilled order cannot be cancelled', async () => {
  assert.deepEqual(await runAction('cancel', 'fulfilled', { role: 'buyer' }), { statusCode: 409, status: 'fulfilled', writes: 0 })
})

test('cancel loses a race to confirmation without overwriting the order', async () => {
  assert.deepEqual(await runAction('cancel', 'sent', { role: 'buyer', race: true }), { statusCode: 409, status: 'confirmed', writes: 0 })
})

test('buyer can confirm a replied quote', async () => {
  assert.deepEqual(await runAction('confirm', 'replied', { role: 'buyer' }), { statusCode: 200, status: 'confirmed', writes: 1 })
})

test('confirmation loses a race to cancellation without overwriting it', async () => {
  assert.deepEqual(await runAction('confirm', 'replied', { role: 'buyer', race: true, raceTo: 'cancelled' }),
    { statusCode: 409, status: 'cancelled', writes: 0 })
})

test('supplier can fulfill a confirmed order', async () => {
  assert.deepEqual(await runAction('fulfill', 'confirmed'), { statusCode: 200, status: 'fulfilled', writes: 1 })
})

test('fulfillment loses a race to preparation without overwriting it', async () => {
  assert.deepEqual(await runAction('fulfill', 'confirmed', { race: true, raceTo: 'preparing' }),
    { statusCode: 409, status: 'preparing', writes: 0 })
})

for (const { action, from, to, role, raceTo } of [
  { action: 'prepare', from: 'confirmed', to: 'preparing', role: 'supplier', raceTo: 'fulfilled' },
  { action: 'dispatch', from: 'preparing', to: 'dispatched', role: 'supplier', raceTo: 'cancelled' },
  { action: 'deliver', from: 'dispatched', to: 'fulfilled', role: 'buyer', raceTo: 'cancelled' }
]) {
  test(`${action} advances an order from ${from} to ${to}`, async () => {
    assert.deepEqual(await runAction(action, from, { role }), { statusCode: 200, status: to, writes: 1 })
  })

  test(`${action} does not overwrite a concurrent ${raceTo} state`, async () => {
    assert.deepEqual(await runAction(action, from, { role, race: true, raceTo }),
      { statusCode: 409, status: raceTo, writes: 0 })
  })
}
