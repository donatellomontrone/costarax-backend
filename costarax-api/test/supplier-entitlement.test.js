const test = require('node:test')
const assert = require('node:assert/strict')
const { supplierEntitlement } = require('../lib/supplier-entitlement')

const now = new Date('2026-12-17T00:00:00Z')
const approved = { active: true, status: 'approved', trial_ends_at: null }

test('expired Corporate subscription has no active entitlement', () => {
  const result = supplierEntitlement(
    { ...approved, active: false, subscription_plan: 'corporate' },
    { status: 'active', current_period_end: '2026-12-01T00:00:00Z' }, now)
  assert.equal(result.membership_state, 'expired')
  assert.equal(result.entitlements_active, false)
})

test('paid and valid trial memberships activate entitlements', () => {
  const paid = supplierEntitlement(approved,
    { status: 'active', current_period_end: '2027-01-01T00:00:00Z' }, now)
  const trial = supplierEntitlement({ ...approved, trial_ends_at: '2027-01-01T00:00:00Z' }, null, now)
  assert.equal(paid.membership_state, 'paid')
  assert.equal(paid.entitlements_active, true)
  assert.equal(trial.membership_state, 'trial')
  assert.equal(trial.entitlements_active, true)
})

test('pending checkout and paused supplier do not gain paid benefits', () => {
  const pending = supplierEntitlement(approved,
    { status: 'pending', current_period_end: '2027-01-01T00:00:00Z' }, now)
  const paused = supplierEntitlement({ ...approved, active: false },
    { status: 'active', current_period_end: '2027-01-01T00:00:00Z' }, now)
  assert.equal(pending.entitlements_active, false)
  assert.equal(paused.membership_state, 'paused')
  assert.equal(paused.entitlements_active, false)
})

test('expired subscription cannot regain benefits through a future trial date', () => {
  const result = supplierEntitlement(
    { ...approved, trial_ends_at: '2027-01-01T00:00:00Z' },
    { status: 'expired', current_period_end: '2026-12-01T00:00:00Z' }, now)
  assert.equal(result.membership_state, 'expired')
  assert.equal(result.entitlements_active, false)
})
