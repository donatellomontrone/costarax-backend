const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

test('admin can create a supplier with separate legal and contact fields without sending an invite', async () => {
  let saved = null
  let invites = 0
  const db = {
    auth: { admin: { createUser: async () => { invites++; return {} } } },
    from(table) { return {
      insert(payload) { if (table === 'suppliers') saved = payload; return this },
      select() { return this },
      single: async () => ({ data: { id: 'supplier-1', name: 'Curated Foods' }, error: null }),
      then(resolve) { return Promise.resolve({ error: null }).then(resolve) }
    } }
  }
  const source = fs.readFileSync(path.join(__dirname, '../lib/admin-routes/suppliers/index.js'), 'utf8')
  const module = { exports: {} }
  vm.runInNewContext(source, { module, exports: module.exports, require(id) {
    if (id === '../../supabase-admin') return { supabaseAdmin: db, requireAdmin: async () => ({ user: { id: 'admin-1' } }) }
    if (id === '../../email') return { sendEmail: async () => { invites++ } }
    throw new Error(id)
  }, console })
  const req = { method: 'POST', body: {
    name: 'Curated Foods', legal_name: 'Curated Selections Food Store Inc.', category: 'general',
    contact_name: 'Test Contact', contact_phone: '+639171234567', contact_email: 'test@example.com',
    send_invite: false
  } }
  const res = { status(code) { this.code = code; return this }, json(body) { this.body = body; return this } }
  await module.exports(req, res)
  assert.equal(res.code, 201)
  assert.equal(saved.name, 'Curated Foods')
  assert.equal(saved.legal_name, 'Curated Selections Food Store Inc.')
  assert.equal(saved.contact_name, 'Test Contact')
  assert.equal(saved.contact_phone, '+639171234567')
  assert.equal(invites, 0)
  assert.equal(res.body.inviteSent, false)
})
