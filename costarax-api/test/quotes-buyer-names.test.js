const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../api/quotes/index.js'), 'utf8')

async function getBuyerQuotes({ authenticated = true, supplierRows = [] } = {}) {
  const queries = []
  const ownQuotes = [
    { id: 'quote-1', buyer_business_id: 'buyer-1', supplier_id: 'supplier-1' },
    { id: 'quote-2', buyer_business_id: 'buyer-1', supplier_id: 'supplier-missing' }
  ]
  const allQuotes = [...ownQuotes, { id: 'other-quote', buyer_business_id: 'buyer-2', supplier_id: 'supplier-other' }]
  const supabaseAdmin = {
    from(table) {
      const filters = []
      const query = {
        select() { return this },
        eq(column, value) { filters.push([column, value]); return this },
        in(column, values) { filters.push([column, values]); return this },
        order() { return this },
        async maybeSingle() { return { data: table === 'businesses' ? { id: 'buyer-1' } : null } },
        then(resolve) {
          queries.push({ table, filters })
          if (table === 'quote_requests') {
            const buyerId = filters.find(([column]) => column === 'buyer_business_id')?.[1]
            return resolve({ data: allQuotes.filter(q => q.buyer_business_id === buyerId), error: null })
          }
          if (table === 'suppliers') {
            const ids = filters.find(([column]) => column === 'id')?.[1] || []
            return resolve({ data: supplierRows.filter(s => ids.includes(s.id)), error: null })
          }
          throw new Error(`Unexpected table ${table}`)
        }
      }
      return query
    }
  }
  const mocks = {
    '../../lib/supabase-admin': { supabaseAdmin, requireAuth: async () => authenticated
      ? { user: { id: 'user-1', email: 'buyer@example.com' }, profile: { role: 'buyer' } }
      : null },
    '../../lib/email': { sendEmail: async () => {}, quoteReceivedEmail: () => ({}) },
    '../../lib/notify': { notify: () => {} },
    '../../lib/cors': { applyCors: () => false },
    '../../lib/user-context': {
      resolveSupplierMembership: async () => null,
      resolveBusinessMembership: async () => null
    }
  }
  const module = { exports: {} }
  vm.runInNewContext(source, { module, exports: module.exports, require: id => mocks[id], console })
  const res = { statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this }
  }
  await module.exports({ method: 'GET' }, res)
  return { res, queries }
}

test('buyer receives names only for suppliers referenced by own quotes', async () => {
  const { res, queries } = await getBuyerQuotes({ supplierRows: [
    { id: 'supplier-1', name: 'Own Supplier', logo_url: 'own.png' },
    { id: 'supplier-other', name: 'Other Buyer Supplier', logo_url: 'other.png' }
  ] })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(Array.from(res.body, q => q.id), ['quote-1', 'quote-2'])
  assert.equal(res.body[0].suppliers.name, 'Own Supplier')
  assert.equal(res.body[1].suppliers, null)
  const lookup = queries.find(q => q.table === 'suppliers')
  assert.deepEqual(Array.from(lookup.filters[0][1]), ['supplier-1', 'supplier-missing'])
  assert.equal(JSON.stringify(res.body).includes('supplier-other'), false)
})

test('unauthenticated request does not query quotes or suppliers', async () => {
  const { queries } = await getBuyerQuotes({ authenticated: false })
  assert.equal(queries.length, 0)
})
