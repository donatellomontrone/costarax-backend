function supplierEntitlement(supplier, subscription, now = new Date()) {
  const active = supplier.active === true && supplier.status === 'approved'
  const periodEnd = subscription?.current_period_end || null
  const trialEnd = supplier.trial_ends_at || null
  const expiredPeriod = periodEnd && new Date(periodEnd) <= now
  const expiredTrial = trialEnd && new Date(trialEnd) <= now
  let membershipState

  if (subscription?.status === 'active' && expiredPeriod) membershipState = 'expired'
  else if (subscription?.status === 'past_due' || subscription?.status === 'cancelled') membershipState = 'expired'
  else if (subscription?.status === 'active' && periodEnd) membershipState = active ? 'paid' : 'paused'
  else if (expiredTrial) membershipState = 'expired'
  else if (trialEnd) membershipState = active ? 'trial' : 'paused'
  else membershipState = active ? 'setup_pending' : 'paused'

  return {
    membership_state: membershipState,
    entitlements_active: active && (membershipState === 'paid' || membershipState === 'trial'),
    subscription_status: subscription?.status || null,
    current_period_end: periodEnd,
    trial_ends_at: trialEnd,
  }
}

module.exports = { supplierEntitlement }
