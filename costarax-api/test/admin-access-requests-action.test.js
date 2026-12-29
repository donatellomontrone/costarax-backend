const test = require('node:test')
const assert = require('node:assert/strict')

const state = { operations: [], requestStatus: 'pending', failLink: false, failRevert: false, role: 'buyer' }
const request = () => ({ id: 'request-1', requested_role: state.role, company_name: 'Test Business', contact_email: 'test@example.com', business_type: 'Restaurant' })

const db = {
  auth: { admin: {
    createUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }),
    generateLink: async () => ({ data: { properties: { action_link: 'https://example.com/recovery' } }, error: null }),
  } },
  from(table) {
    const query = {
      update(values) { this.operation = 'update'; this.values = values; return this },
      delete() { this.operation = 'delete'; return this },
      eq() { return this },
      select() {
        if (table === 'access_requests') {
          if (this.values.status === 'pending') {
            state.operations.push(['revert', state.failRevert ? 'failed' : 'ok'])
            if (state.failRevert) return Promise.resolve({ data: null, error: { message: 'revert unavailable' } })
            state.requestStatus = 'pending'
            return Promise.resolve({ data: [{ id: 'request-1' }], error: null })
          }
          state.operations.push(['claim', this.values.status])
          state.requestStatus = this.values.status
          return Promise.resolve({ data: [request()], error: null })
        }
        return this
      },
      single() { return Promise.resolve({ data: { id: 'entity-1' }, error: null }) },
      insert(values) {
        state.operations.push(['insert', table, values])
        if (table === 'organization_members') return Promise.resolve({ error: state.failLink ? { message: 'membership unavailable' } : null })
        return this
      },
      upsert() { state.operations.push(['upsert', table]); return Promise.resolve({ error: null }) },
      then(resolve, reject) {
        if (this.operation === 'delete') state.operations.push(['delete', table])
        if (table === 'access_requests' && this.operation === 'update') state.requestStatus = this.values.status
        return Promise.resolve({ error: null }).then(resolve, reject)
      },
      catch(reject) { return this.then(undefined, reject) },
    }
    return query
  },
}

function mock(path, exports) {
  const filename = require.resolve(path)
  require.cache[filename] = { id: filename, filename, loaded: true, exports }
}
mock('../lib/supabase-admin', { supabaseAdmin: db, requireAdmin: async () => ({ user: { id: 'admin-1' }, profile: { role: 'admin' } }) })
mock('../lib/email', { sendEmail: async () => {}, welcomeInviteEmail: () => ({ subject: 'Welcome', html: '' }) })
const handler = require('../lib/admin-routes/access-requests-action')

function response() {
  return { status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
}

test('unknown admin action cannot claim or mutate an access request', async () => {
  state.operations = []; state.requestStatus = 'pending'
  const res = response()
  await handler({ method: 'POST', query: { id: 'request-1', action: 'typo' } }, res)
  assert.equal(res.statusCode, 404)
  assert.equal(state.requestStatus, 'pending')
  assert.deepEqual(state.operations, [])
})

for (const role of ['buyer', 'supplier']) {
  test(`${role} membership failure rolls back entity and request claim`, async () => {
    state.operations = []; state.requestStatus = 'pending'; state.failLink = true; state.failRevert = false; state.role = role
    const res = response()
    await handler({ method: 'POST', query: { id: 'request-1', action: 'approve' } }, res)
    assert.equal(res.statusCode, 500)
    assert.match(res.body.error, /membership unavailable/)
    assert.equal(state.requestStatus, 'pending')
    assert.ok(state.operations.some(([op, table]) => op === 'delete' && table === (role === 'buyer' ? 'businesses' : 'suppliers')))
    assert.ok(!state.operations.some(([op, table]) => op === 'insert' && table === 'admin_actions'))
  })

  test(`${role} failed claim restoration requests admin reconciliation, not retry`, async () => {
    state.operations = []; state.requestStatus = 'pending'; state.failLink = true; state.failRevert = true; state.role = role
    const res = response()
    await handler({ method: 'POST', query: { id: 'request-1', action: 'approve' } }, res)
    assert.equal(res.statusCode, 500)
    assert.match(res.body.error, /Contact an administrator/)
    assert.doesNotMatch(res.body.error, /Please retry/)
    assert.equal(state.requestStatus, 'approved')
    assert.ok(state.operations.some(([op, outcome]) => op === 'revert' && outcome === 'failed'))
  })
}
