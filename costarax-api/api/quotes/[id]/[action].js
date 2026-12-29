const { supabaseAdmin, requireAuth } = require('../../../lib/supabase-admin')
const { sendEmail, quoteRepliedEmail, orderConfirmedEmail, orderFulfilledEmail, orderPreparingEmail, orderDispatchedEmail, orderDeliveredSupplierEmail } = require('../../../lib/email')
const { notify } = require('../../../lib/notify')
const { applyCors } = require('../../../lib/cors')
const { resolveBusinessMembership, resolveSupplierMembership } = require('../../../lib/user-context')

module.exports = async (req, res) => {
  if (applyCors(req, res, { methods: 'POST,OPTIONS' })) return
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const auth = await requireAuth(req, res)
  if (!auth) return

  const { id, action } = req.query

  // ── CANCEL / DECLINE ──────────────────────────────────────────────────────
  if (action === 'cancel') {
    if (!['buyer', 'business', 'supplier', 'admin', 'super_admin'].includes(auth.profile.role)) return res.status(403).json({ error: 'Not authorized' })
    const { data: quote } = await supabaseAdmin
      .from('quote_requests').select('buyer_business_id, supplier_id, status').eq('id', id).maybeSingle()
    if (!quote) return res.status(404).json({ error: 'Quote not found' })

    if (auth.profile.role === 'buyer' || auth.profile.role === 'business') {
      let buyerBusinessId = null
      const { data: biz } = await supabaseAdmin
        .from('businesses').select('id').eq('contact_email', auth.user.email.toLowerCase()).maybeSingle()
      if (biz) { buyerBusinessId = biz.id } else {
        const org = await resolveBusinessMembership(supabaseAdmin, auth.user.id, auth.user.email)
        buyerBusinessId = org?.business_id || null
      }
      if (!buyerBusinessId || buyerBusinessId !== quote.buyer_business_id) return res.status(403).json({ error: 'Not authorized' })
    } else if (auth.profile.role === 'supplier') {
      const org = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
      if (!org || org.supplier_id !== quote.supplier_id) return res.status(403).json({ error: 'Not authorized' })
    }

    if (quote.status !== 'sent') return res.status(409).json({ error: 'Only a sent quote can be cancelled' })
    const { data: cancelled, error } = await supabaseAdmin.from('quote_requests')
      .update({ status: 'cancelled' }).eq('id', id).eq('status', 'sent').select('id').maybeSingle()
    if (error) return res.status(500).json({ error: error.message })
    if (!cancelled) return res.status(409).json({ error: 'Quote status changed; reload and try again' })
    return res.status(200).json({ message: 'Quote cancelled' })
  }

  // ── REPLY ─────────────────────────────────────────────────────────────────
  if (action === 'reply') {
    if (!['supplier', 'admin', 'super_admin'].includes(auth.profile.role)) return res.status(403).json({ error: 'Supplier access required' })

    const { reply } = req.body || {}
    if (!reply?.trim()) return res.status(400).json({ error: 'Reply text is required' })

    const { data: quote, error: qErr } = await supabaseAdmin
      .from('quote_requests').select('*,businesses(name,contact_email,contact_phone),suppliers(name,contact_phone)').eq('id', id).maybeSingle()
    if (qErr || !quote) return res.status(404).json({ error: 'Quote not found' })

    // Ownership: a supplier may only reply to quotes addressed to their own
    // supplier account. Without this any logged-in supplier could overwrite a
    // competitor's reply and email that buyer. Admins bypass the check.
    if (!['admin', 'super_admin'].includes(auth.profile.role)) {
      const org = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
      if (!org || org.supplier_id !== quote.supplier_id) return res.status(403).json({ error: 'Not authorized' })
    }

    if (!['sent', 'replied'].includes(quote.status)) return res.status(409).json({ error: 'Only an open quote can be replied to' })
    const { data: updated, error } = await supabaseAdmin.from('quote_requests').update({
      reply: reply.trim(), status: 'replied', replied_at: new Date().toISOString()
    }).eq('id', id).in('status', ['sent', 'replied']).select('id').maybeSingle()
    if (error) return res.status(500).json({ error: error.message })
    if (!updated) return res.status(409).json({ error: 'Quote status changed; reload and try again' })

    const buyerEmail = quote.businesses?.contact_email
    if (buyerEmail) {
      const tpl = quoteRepliedEmail({ buyerName: quote.businesses?.name, supplierName: quote.suppliers?.name, reply: reply.trim() })
      await sendEmail({ to: buyerEmail, ...tpl }).catch(e => console.log('Email error:', e.message))
    }
    notify({ event: 'quote_replied', to: quote.businesses?.contact_phone, data: { supplierName: quote.suppliers?.name || 'Your supplier' } })
    return res.status(200).json({ message: 'Reply sent' })
  }

  // ── CONFIRM ───────────────────────────────────────────────────────────────
  if (action === 'confirm') {
    if (!['buyer', 'business', 'admin', 'super_admin'].includes(auth.profile.role)) return res.status(403).json({ error: 'Buyer access required' })

    const { order_notes, total_amount_php } = req.body || {}

    const { data: quote, error: qErr } = await supabaseAdmin
      .from('quote_requests').select('*,businesses(name,contact_email,contact_phone),suppliers(name,contact_phone)').eq('id', id).maybeSingle()
    if (qErr || !quote) return res.status(404).json({ error: 'Quote not found' })
    if (quote.status !== 'replied') return res.status(400).json({ error: 'Quote must be in replied status to confirm' })

    if (!['admin', 'super_admin'].includes(auth.profile.role)) {
      let buyerBusinessId = null
      const { data: biz } = await supabaseAdmin.from('businesses').select('id').eq('contact_email', auth.user.email.toLowerCase()).maybeSingle()
      if (biz) { buyerBusinessId = biz.id } else {
        const org = await resolveBusinessMembership(supabaseAdmin, auth.user.id, auth.user.email)
        buyerBusinessId = org?.business_id || null
      }
      if (!buyerBusinessId || buyerBusinessId !== quote.buyer_business_id) return res.status(403).json({ error: 'Not authorized' })
    }

    const totalAmount = total_amount_php != null && !isNaN(Number(total_amount_php))
      ? Number(total_amount_php) : null

    // Generate order number CX-YYYY-NNNN — counter scoped to the current year
    // so it resets each January (previously it kept climbing across years).
    // order_number is a display label; the quote UUID is the real key, so the
    // small residual race under simultaneous confirms only risks a cosmetic
    // duplicate, never data corruption.
    let orderNumber = null
    try {
      const year = new Date().getFullYear()
      const yearStart = new Date(Date.UTC(year, 0, 1)).toISOString()
      const { count } = await supabaseAdmin
        .from('quote_requests')
        .select('*', { count: 'exact', head: true })
        .in('status', ['confirmed', 'fulfilled'])
        .gte('confirmed_at', yearStart)
      const n = String((count || 0) + 1).padStart(4, '0')
      orderNumber = `CX-${year}-${n}`
    } catch (_) {}

    // Defensive payload: drop columns if Postgres reports them missing so the
    // confirm still succeeds even before migrations/orders.sql is applied.
    let payload = {
      status: 'confirmed',
      confirmed_at: new Date().toISOString(),
      order_notes: order_notes?.trim() || null,
      total_amount_php: totalAmount,
      order_number: orderNumber
    }
    const droppedCols = []
    let updateErr = null
    let confirmed = null
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await supabaseAdmin.from('quote_requests').update(payload)
        .eq('id', id).eq('status', 'replied').select('id').maybeSingle()
      if (!r.error) { updateErr = null; confirmed = r.data; break }
      updateErr = r.error
      const msg = String(r.error.message || '')
      const m = msg.match(/column "?([a-z_]+)"? .* does not exist/i)
        || msg.match(/Could not find the '([a-z_]+)' column/i)
      if (m && payload[m[1]] !== undefined) { droppedCols.push(m[1]); delete payload[m[1]]; continue }
      break
    }
    if (updateErr) return res.status(500).json({ error: updateErr.message, droppedColumns: droppedCols })
    if (!confirmed) return res.status(409).json({ error: 'Quote status changed; reload and try again' })

    try {
      const { data: supplierMember } = await supabaseAdmin.from('organization_members').select('user_id').eq('supplier_id', quote.supplier_id).limit(1).maybeSingle()
      if (supplierMember?.user_id) {
        const { data: sp } = await supabaseAdmin.from('profiles').select('email').eq('id', supplierMember.user_id).maybeSingle()
        if (sp?.email) {
          const tpl = orderConfirmedEmail({ supplierName: quote.suppliers?.name, buyerName: quote.businesses?.name, orderNotes: order_notes?.trim() || null })
          await sendEmail({ to: sp.email, ...tpl })
        }
      }
      notify({ event: 'order_confirmed', to: quote.suppliers?.contact_phone, data: { buyerName: quote.businesses?.name || 'A buyer' } })
    } catch (e) { console.log('Email error:', e.message) }

    return res.status(200).json({ message: 'Order confirmed' })
  }

  // ── FULFILL ───────────────────────────────────────────────────────────────
  if (action === 'fulfill') {
    if (!['supplier', 'admin', 'super_admin'].includes(auth.profile.role)) return res.status(403).json({ error: 'Supplier access required' })

    const { data: quote, error: qErr } = await supabaseAdmin
      .from('quote_requests').select('*,businesses(name,contact_email,contact_phone),suppliers(name,contact_phone)').eq('id', id).maybeSingle()
    if (qErr || !quote) return res.status(404).json({ error: 'Quote not found' })
    if (quote.status !== 'confirmed') return res.status(400).json({ error: 'Quote must be confirmed before marking fulfilled' })

    if (!['admin', 'super_admin'].includes(auth.profile.role)) {
      const org = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
      if (!org || org.supplier_id !== quote.supplier_id) return res.status(403).json({ error: 'Not authorized' })
    }

    const { data: fulfilled, error } = await supabaseAdmin.from('quote_requests').update({
      status: 'fulfilled', fulfilled_at: new Date().toISOString()
    }).eq('id', id).eq('status', 'confirmed').select('id').maybeSingle()
    if (error) return res.status(500).json({ error: error.message })
    if (!fulfilled) return res.status(409).json({ error: 'Quote status changed; reload and try again' })

    try {
      const buyerEmail = quote.businesses?.contact_email
      if (buyerEmail) {
        const tpl = orderFulfilledEmail({ buyerName: quote.businesses?.name, supplierName: quote.suppliers?.name, products: quote.products_summary })
        await sendEmail({ to: buyerEmail, ...tpl })
      }
      notify({ event: 'order_fulfilled', to: quote.businesses?.contact_phone, data: { supplierName: quote.suppliers?.name || 'Your supplier' } })
    } catch (e) { console.log('Email error:', e.message) }

    return res.status(200).json({ message: 'Order marked as fulfilled' })
  }

  // ── REVIEW ────────────────────────────────────────────────────────────────
  if (action === 'review') {
    if (!['buyer', 'business', 'admin', 'super_admin'].includes(auth.profile.role)) return res.status(403).json({ error: 'Buyer access required' })

    const { order_rating, delivery_rating, comment } = req.body || {}
    const or = parseInt(order_rating), dr = parseInt(delivery_rating)
    if (!or || or < 1 || or > 5) return res.status(400).json({ error: 'Order rating must be between 1 and 5' })
    if (!dr || dr < 1 || dr > 5) return res.status(400).json({ error: 'Delivery rating must be between 1 and 5' })

    const { data: quote } = await supabaseAdmin
      .from('quote_requests').select('buyer_business_id, supplier_id, status').eq('id', id).maybeSingle()
    if (!quote) return res.status(404).json({ error: 'Quote not found' })
    if (quote.status !== 'fulfilled') return res.status(400).json({ error: 'Order must be fulfilled to leave a review' })

    if (!['admin', 'super_admin'].includes(auth.profile.role)) {
      let buyerBusinessId = null
      const { data: biz } = await supabaseAdmin.from('businesses').select('id').eq('contact_email', auth.user.email.toLowerCase()).maybeSingle()
      if (biz) { buyerBusinessId = biz.id } else {
        const org = await resolveBusinessMembership(supabaseAdmin, auth.user.id, auth.user.email)
        buyerBusinessId = org?.business_id || null
      }
      if (!buyerBusinessId || buyerBusinessId !== quote.buyer_business_id) return res.status(403).json({ error: 'Not authorized' })
    }

    const avgRating = Math.round((or + dr) / 2)
    const { error } = await supabaseAdmin.from('reviews').upsert({
      quote_id: id,
      buyer_business_id: quote.buyer_business_id,
      supplier_id: quote.supplier_id,
      rating: avgRating,
      order_rating: or,
      delivery_rating: dr,
      comment: comment?.trim() || null
    }, { onConflict: 'quote_id' })

    if (error) return res.status(500).json({ error: error.message })
    return res.status(201).json({ message: 'Review submitted' })
  }

  // ── PREPARE ───────────────────────────────────────────────────────────────
  if (action === 'prepare') {
    if (!['supplier', 'admin', 'super_admin'].includes(auth.profile.role)) return res.status(403).json({ error: 'Supplier access required' })

    const { data: quote, error: qErr } = await supabaseAdmin
      .from('quote_requests').select('*,businesses(name,contact_email,contact_phone),suppliers(name,contact_phone)').eq('id', id).maybeSingle()
    if (qErr || !quote) return res.status(404).json({ error: 'Quote not found' })
    if (quote.status !== 'confirmed') return res.status(400).json({ error: 'Quote must be confirmed before marking as preparing' })

    if (!['admin', 'super_admin'].includes(auth.profile.role)) {
      const org = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
      if (!org || org.supplier_id !== quote.supplier_id) return res.status(403).json({ error: 'Not authorized' })
    }

    const { data: prepared, error } = await supabaseAdmin.from('quote_requests').update({
      status: 'preparing', preparing_at: new Date().toISOString()
    }).eq('id', id).eq('status', 'confirmed').select('id').maybeSingle()
    if (error) return res.status(500).json({ error: error.message })
    if (!prepared) return res.status(409).json({ error: 'Quote status changed; reload and try again' })

    try {
      const buyerEmail = quote.businesses?.contact_email
      if (buyerEmail) {
        const tpl = orderPreparingEmail({ buyerName: quote.businesses?.name, supplierName: quote.suppliers?.name })
        await sendEmail({ to: buyerEmail, ...tpl }).catch(e => console.log('Email error:', e.message))
      }
    } catch (_) {}
    return res.status(200).json({ message: 'Order marked as preparing' })
  }

  // ── DISPATCH ──────────────────────────────────────────────────────────────
  if (action === 'dispatch') {
    if (!['supplier', 'admin', 'super_admin'].includes(auth.profile.role)) return res.status(403).json({ error: 'Supplier access required' })

    const { data: quote, error: qErr } = await supabaseAdmin
      .from('quote_requests').select('*,businesses(name,contact_email,contact_phone),suppliers(name,contact_phone)').eq('id', id).maybeSingle()
    if (qErr || !quote) return res.status(404).json({ error: 'Quote not found' })
    if (quote.status !== 'preparing') return res.status(400).json({ error: 'Quote must be in preparing status to dispatch' })

    if (!['admin', 'super_admin'].includes(auth.profile.role)) {
      const org = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
      if (!org || org.supplier_id !== quote.supplier_id) return res.status(403).json({ error: 'Not authorized' })
    }

    const { data: dispatched, error } = await supabaseAdmin.from('quote_requests').update({
      status: 'dispatched', dispatched_at: new Date().toISOString()
    }).eq('id', id).eq('status', 'preparing').select('id').maybeSingle()
    if (error) return res.status(500).json({ error: error.message })
    if (!dispatched) return res.status(409).json({ error: 'Quote status changed; reload and try again' })

    try {
      const buyerEmail = quote.businesses?.contact_email
      if (buyerEmail) {
        const tpl = orderDispatchedEmail({ buyerName: quote.businesses?.name, supplierName: quote.suppliers?.name })
        await sendEmail({ to: buyerEmail, ...tpl }).catch(e => console.log('Email error:', e.message))
      }
      notify({ event: 'order_dispatched', to: quote.businesses?.contact_phone, data: { supplierName: quote.suppliers?.name || 'Your supplier' } })
    } catch (_) {}
    return res.status(200).json({ message: 'Order dispatched' })
  }

  // ── DELIVER ───────────────────────────────────────────────────────────────
  if (action === 'deliver') {
    if (!['buyer', 'business', 'admin', 'super_admin'].includes(auth.profile.role)) return res.status(403).json({ error: 'Buyer access required' })

    const { data: quote, error: qErr } = await supabaseAdmin
      .from('quote_requests').select('*,businesses(name,contact_email,contact_phone),suppliers(name,contact_phone)').eq('id', id).maybeSingle()
    if (qErr || !quote) return res.status(404).json({ error: 'Quote not found' })
    if (quote.status !== 'dispatched') return res.status(400).json({ error: 'Order must be dispatched before confirming delivery' })

    if (!['admin', 'super_admin'].includes(auth.profile.role)) {
      let buyerBusinessId = null
      const { data: biz } = await supabaseAdmin.from('businesses').select('id').eq('contact_email', auth.user.email.toLowerCase()).maybeSingle()
      if (biz) { buyerBusinessId = biz.id } else {
        const org = await resolveBusinessMembership(supabaseAdmin, auth.user.id, auth.user.email)
        buyerBusinessId = org?.business_id || null
      }
      if (!buyerBusinessId || buyerBusinessId !== quote.buyer_business_id) return res.status(403).json({ error: 'Not authorized' })
    }

    // Confirming delivery marks as fulfilled, which unlocks the existing review flow
    const { data: delivered, error } = await supabaseAdmin.from('quote_requests').update({
      status: 'fulfilled', fulfilled_at: new Date().toISOString()
    }).eq('id', id).eq('status', 'dispatched').select('id').maybeSingle()
    if (error) return res.status(500).json({ error: error.message })
    if (!delivered) return res.status(409).json({ error: 'Quote status changed; reload and try again' })

    try {
      const { data: member } = await supabaseAdmin.from('organization_members').select('user_id').eq('supplier_id', quote.supplier_id).limit(1).maybeSingle()
      if (member?.user_id) {
        const { data: sp } = await supabaseAdmin.from('profiles').select('email').eq('id', member.user_id).maybeSingle()
        if (sp?.email) {
          const tpl = orderDeliveredSupplierEmail({ buyerName: quote.businesses?.name, supplierName: quote.suppliers?.name })
          await sendEmail({ to: sp.email, ...tpl }).catch(e => console.log('Email error:', e.message))
        }
      }
    } catch (_) {}
    return res.status(200).json({ message: 'Delivery confirmed' })
  }

  // ── RECURRING ─────────────────────────────────────────────────────────────
  if (action === 'recurring') {
    if (!['buyer', 'business', 'admin', 'super_admin'].includes(auth.profile.role)) return res.status(403).json({ error: 'Buyer access required' })

    const { freq } = req.body || {}
    const validFreqs = ['weekly', 'biweekly', 'monthly', null]
    if (!validFreqs.includes(freq)) return res.status(400).json({ error: 'Invalid freq — use weekly, biweekly, monthly, or null' })

    if (!['admin', 'super_admin'].includes(auth.profile.role)) {
      const { data: quote } = await supabaseAdmin
        .from('quote_requests').select('buyer_business_id').eq('id', id).maybeSingle()
      if (!quote) return res.status(404).json({ error: 'Quote not found' })
      let buyerBusinessId = null
      const { data: biz } = await supabaseAdmin.from('businesses').select('id').eq('contact_email', auth.user.email.toLowerCase()).maybeSingle()
      if (biz) { buyerBusinessId = biz.id } else {
        const org = await resolveBusinessMembership(supabaseAdmin, auth.user.id, auth.user.email)
        buyerBusinessId = org?.business_id || null
      }
      if (!buyerBusinessId || buyerBusinessId !== quote.buyer_business_id) return res.status(403).json({ error: 'Not authorized' })
    }

    const { error } = await supabaseAdmin
      .from('quote_requests').update({ recurring_freq: freq || null }).eq('id', id)
    if (error) return res.status(500).json({ error: error.message })
    return res.status(200).json({ message: 'Recurring frequency updated', freq: freq || null })
  }

  return res.status(404).json({ error: 'Unknown action' })
}
