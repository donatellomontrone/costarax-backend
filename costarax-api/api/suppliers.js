const { supabaseAdmin, verifyToken, requireAuth } = require('../lib/supabase-admin')
const { sendEmail } = require('../lib/email')
const { applyCors } = require('../lib/cors')
const { resolveSupplierMembership } = require('../lib/user-context')
const { chunkArray, pruneUnreferencedProducts } = require('../lib/orphan-products')
const { looseComparisonKey } = require('../lib/comparison-key')
const { supplierEntitlement } = require('../lib/supplier-entitlement')

const PRODUCT_METADATA_COLUMNS = [
  'producer',
  'brand',
  'cut_type',
  'grade_spec',
  'origin_series',
  'form_factor',
  'pack_weight',
]
const SUPABASE_PAGE_SIZE = 1000
const supplierLabel = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 160) || null

async function fetchSupplierPriceRows(supplierId) {
  const rows = []
  let from = 0

  while (true) {
    const to = from + SUPABASE_PAGE_SIZE - 1
    let { data, error } = await supabaseAdmin
      .from('supplier_prices')
      .select('id, product_id, price_php, stock_qty, unit, updated_at, active, supplier_group, supplier_subgroup')
      .eq('supplier_id', supplierId)
      .range(from, to)
    if (error && /supplier_group|supplier_subgroup/i.test(error.message || '')) {
      ;({ data, error } = await supabaseAdmin.from('supplier_prices')
        .select('id, product_id, price_php, stock_qty, unit, updated_at, active')
        .eq('supplier_id', supplierId).range(from, to))
      if (data) data = data.map(row => ({ ...row, supplier_group: null, supplier_subgroup: null }))
    }
    if (error) throw new Error(error.message)
    if (data?.length) rows.push(...data)
    if (!data || data.length < SUPABASE_PAGE_SIZE) break
    from += SUPABASE_PAGE_SIZE
  }

  return rows
}

async function fetchProductsByIds(productIds) {
  const ids = [...new Set((productIds || []).filter(Boolean))]
  if (!ids.length) return {}

  const includeMetadata = await productMetadataSchemaSupported()
  const selectCols = productSelectColumns(includeMetadata)
  const productMap = {}

  for (const batch of chunkArray(ids)) {
    const { data: prods, error: prodErr } = await supabaseAdmin
      .from('products')
      .select(selectCols)
      .in('id', batch)
    if (prodErr) throw new Error(prodErr.message)
    ;(prods || []).forEach(p => { productMap[p.id] = p })
  }

  return productMap
}

async function deleteSupplierPricesByProductIds(supplierId, productIds) {
  for (const batch of chunkArray(normalizeUuidArray(productIds))) {
    const { error } = await supabaseAdmin
      .from('supplier_prices')
      .delete()
      .eq('supplier_id', supplierId)
      .in('product_id', batch)
    if (error) throw new Error(error.message)
  }
}
let _productMetadataSchemaSupported = null
async function productMetadataSchemaSupported() {
  if (_productMetadataSchemaSupported !== null) return _productMetadataSchemaSupported
  const { error } = await supabaseAdmin
    .from('products')
    .select(`id, ${PRODUCT_METADATA_COLUMNS.join(', ')}`)
    .limit(1)
  _productMetadataSchemaSupported = !error
  return _productMetadataSchemaSupported
}
function productSelectColumns(includeMetadata) {
  const base = ['id', 'canonical_name', 'default_unit', 'category_id', 'image_url']
  return includeMetadata ? [...base, ...PRODUCT_METADATA_COLUMNS].join(', ') : base.join(', ')
}

// Fields a supplier can edit themselves (no name/tin/verified/plan/status/trial)
const SUPPLIER_EDITABLE = [
  'tagline', 'description', 'categories', 'category', 'certifications',
  'delivery_days', 'city', 'region', 'delivery_areas',
  'minimum_order_php', 'payment_terms', 'credit_terms',
  'lead_time_days', 'price_validity_days',
  'contact_name', 'contact_phone', 'contact_email',
  'years_in_business', 'vat_registered', 'cold_chain', 'sample_available',
]

module.exports = async (req, res) => {
  try {
    if (applyCors(req, res, { methods: 'GET,POST,PATCH,OPTIONS' })) return

    const route = req.query?.__route

    if (req.method === 'GET' && (route === 'my-prices' || route === 'products-state')) {
      const auth = await requireAuth(req, res)
      if (!auth) return

      const orgMember = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
      if (!orgMember?.supplier_id) return res.status(404).json({ error: 'No supplier linked' })

      const state = await buildSupplierProductsState(orgMember.supplier_id)
      return res.status(200).json(state)
    }

    if (req.method === 'POST' && route === 'product-action') {
      const auth = await requireAuth(req, res)
      if (!auth) return
      if (!['supplier', 'admin', 'super_admin'].includes(auth.profile.role)) {
        return res.status(403).json({ error: 'Supplier access required' })
      }

      const orgMember = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
      if (!orgMember?.supplier_id) {
        return res.status(403).json({ error: 'No supplier account linked to this user' })
      }

      const supplierId = orgMember.supplier_id
      const body = req.body || {}
      const action = body.action

      if (!action) return res.status(400).json({ error: 'Missing product action' })

      if (action === 'set_visibility') {
        const productIds = normalizeUuidArray(body.product_ids || body.product_id)
        const makeActive = body.make_active === true
        if (!productIds.length) return res.status(400).json({ error: 'No product selected' })

        for (const batch of chunkArray(productIds)) {
          const { error } = await supabaseAdmin
            .from('supplier_prices')
            .update({ active: makeActive, updated_at: new Date().toISOString() })
            .eq('supplier_id', supplierId)
            .in('product_id', batch)
          if (error) return res.status(500).json({ error: error.message })
        }

        const state = await buildSupplierProductsState(supplierId)
        return res.status(200).json({
          message: makeActive ? `Made ${productIds.length} product${productIds.length > 1 ? 's' : ''} visible`
                              : `Hidden ${productIds.length} product${productIds.length > 1 ? 's' : ''}`,
          state,
        })
      }

      if (action === 'delete_products') {
        const productIds = normalizeUuidArray(body.product_ids || body.product_id)
        if (!productIds.length) return res.status(400).json({ error: 'No product selected' })

        let pruneSummary = null
        try {
          await deleteSupplierPricesByProductIds(supplierId, productIds)
          pruneSummary = await pruneUnreferencedProducts(supabaseAdmin, productIds)
        } catch (error) {
          return res.status(500).json({ error: error.message })
        }

        const state = await buildSupplierProductsState(supplierId)
        return res.status(200).json({
          message: `Deleted ${productIds.length} product${productIds.length > 1 ? 's' : ''}`,
          state,
          cleanup: pruneSummary,
        })
      }

      if (action === 'delete_uploads') {
        const uploadIds = normalizeUuidArray(body.upload_ids || body.upload_id)
        if (!uploadIds.length) return res.status(400).json({ error: 'No upload selected' })

        const { error } = await supabaseAdmin
          .from('price_list_uploads')
          .delete()
          .eq('supplier_id', supplierId)
          .in('id', uploadIds)
        if (error) return res.status(500).json({ error: error.message })

        const state = await buildSupplierProductsState(supplierId)
        return res.status(200).json({
          message: `Deleted ${uploadIds.length} upload histor${uploadIds.length > 1 ? 'ies' : 'y'}`,
          state,
        })
      }

      if (action === 'update_stock') {
        const productId = body.product_id
        const stockQty = body.stock_qty === '' || body.stock_qty === undefined ? null : body.stock_qty
        if (!isUuid(productId)) return res.status(400).json({ error: 'Invalid product id' })
        if (stockQty !== null && (!Number.isFinite(Number(stockQty)) || Number(stockQty) < 0)) {
          return res.status(400).json({ error: 'Stock must be a non-negative number or empty' })
        }

        const { error } = await supabaseAdmin
          .from('supplier_prices')
          .update({ stock_qty: stockQty === null ? null : Number(stockQty), updated_at: new Date().toISOString() })
          .eq('supplier_id', supplierId)
          .eq('product_id', productId)
        if (error) return res.status(500).json({ error: error.message })

        const state = await buildSupplierProductsState(supplierId)
        return res.status(200).json({ message: 'Stock updated', state })
      }

      if (action === 'add_single_item') {
        const name = String(body.name || '').trim()
        const unit = String(body.unit || '').trim()
        const category = String(body.category || 'dry').trim()
        const price = Number(body.price)
        const stockQty = body.stock_qty === '' || body.stock_qty === undefined ? null : Number(body.stock_qty)
        const supplier_group = supplierLabel(body.supplier_group)
        const supplier_subgroup = supplierLabel(body.supplier_subgroup)
        const metadata = {
          producer: String(body.producer || '').trim() || null,
          brand: String(body.brand || '').trim() || null,
          cut_type: String(body.cut_type || '').trim() || null,
          grade_spec: String(body.grade_spec || '').trim() || null,
          origin_series: String(body.origin_series || '').trim() || null,
          form_factor: String(body.form_factor || '').trim() || null,
          pack_weight: String(body.pack_weight || '').trim() || null,
        }

        if (!name) return res.status(400).json({ error: 'Product name is required' })
        if (!unit) return res.status(400).json({ error: 'Unit is required' })
        if (!Number.isFinite(price) || price <= 0) return res.status(400).json({ error: 'Price must be greater than 0' })
        if (stockQty !== null && (!Number.isFinite(stockQty) || stockQty < 0)) {
          return res.status(400).json({ error: 'Stock must be a non-negative number or empty' })
        }

        let productId = null
        const { data: existingProduct } = await supabaseAdmin
          .from('products')
          .select('id')
          .ilike('canonical_name', name)
          .limit(1)
          .maybeSingle()

        if (existingProduct?.id) {
          productId = existingProduct.id
        } else {
          const schemaSupportsMeta = await productMetadataSchemaSupported()
          const comparison_key = looseComparisonKey(name, metadata)
          const insertPayload = schemaSupportsMeta
            ? { canonical_name: name, default_unit: unit, category_id: category, active: true, comparison_key, ...metadata }
            : { canonical_name: name, default_unit: unit, category_id: category, active: true, comparison_key }
          const { data: createdProduct, error: createErr } = await supabaseAdmin
            .from('products')
            .insert(insertPayload)
            .select('id')
            .single()
          if (createErr) return res.status(500).json({ error: createErr.message })
          productId = createdProduct.id
        }

        await supabaseAdmin
          .from('supplier_prices')
          .delete()
          .eq('supplier_id', supplierId)
          .eq('product_id', productId)

        const { error: insertErr } = await supabaseAdmin
          .from('supplier_prices')
          .insert({
            supplier_id: supplierId,
            product_id: productId,
            price_php: price,
            unit,
            stock_qty: stockQty,
            supplier_group,
            supplier_subgroup,
            active: true,
            updated_at: new Date().toISOString(),
          })
        if (insertErr) return res.status(500).json({ error: insertErr.message })

        const state = await buildSupplierProductsState(supplierId)
        return res.status(200).json({ message: `Added "${name}"`, state })
      }

      if (action === 'edit_product') {
        const productId = body.product_id
        const newName = String(body.name || '').trim()
        const newUnit = String(body.unit || '').trim()
        const newPrice = Number(body.price)
        const newCategory = String(body.category || 'dry').trim()
        const stockQty = body.stock_qty === '' || body.stock_qty === undefined ? null : Number(body.stock_qty)
        const newActive = body.active === false ? false : true
        const metadata = {
          producer: String(body.producer || '').trim() || null,
          brand: String(body.brand || '').trim() || null,
          cut_type: String(body.cut_type || '').trim() || null,
          grade_spec: String(body.grade_spec || '').trim() || null,
          origin_series: String(body.origin_series || '').trim() || null,
          form_factor: String(body.form_factor || '').trim() || null,
          pack_weight: String(body.pack_weight || '').trim() || null,
        }

        if (!isUuid(productId)) return res.status(400).json({ error: 'Invalid product id' })
        if (!newName) return res.status(400).json({ error: 'Product name is required' })
        if (!newUnit) return res.status(400).json({ error: 'Unit is required' })
        if (!Number.isFinite(newPrice) || newPrice <= 0) return res.status(400).json({ error: 'Price must be greater than 0' })
        if (stockQty !== null && (!Number.isFinite(stockQty) || stockQty < 0)) {
          return res.status(400).json({ error: 'Stock must be a non-negative number or empty' })
        }

        const { data: existingPrice, error: priceFetchErr } = await supabaseAdmin
          .from('supplier_prices')
          .select('supplier_id, product_id, stock_qty, active, supplier_group, supplier_subgroup')
          .eq('supplier_id', supplierId)
          .eq('product_id', productId)
          .limit(1)
          .maybeSingle()
        if (priceFetchErr) return res.status(500).json({ error: priceFetchErr.message })
        if (!existingPrice) return res.status(404).json({ error: 'Product not found in your price list' })
        const supplier_group = body.supplier_group === undefined ? existingPrice.supplier_group : supplierLabel(body.supplier_group)
        const supplier_subgroup = body.supplier_subgroup === undefined ? existingPrice.supplier_subgroup : supplierLabel(body.supplier_subgroup)

        const includeMetadata = await productMetadataSchemaSupported()
        const { data: sourceProduct, error: prodErr } = await supabaseAdmin
          .from('products')
          .select(productSelectColumns(includeMetadata))
          .eq('id', productId)
          .maybeSingle()
        if (prodErr) return res.status(500).json({ error: prodErr.message })

        const { count: supplierCount, error: countErr } = await supabaseAdmin
          .from('supplier_prices')
          .select('supplier_id', { count: 'exact', head: true })
          .eq('product_id', productId)
        if (countErr) return res.status(500).json({ error: countErr.message })

        let targetProductId = productId
        if ((supplierCount || 0) > 1 && sourceProduct) {
          const clonePayload = {
            canonical_name: newName,
            default_unit: newUnit,
            category_id: newCategory || sourceProduct.category_id,
            image_url: sourceProduct.image_url || null,
            active: true,
            ...(includeMetadata ? metadata : {}),
          }
          const { data: clonedProduct, error: cloneErr } = await supabaseAdmin
            .from('products')
            .insert(clonePayload)
            .select('id')
            .single()
          if (cloneErr) return res.status(500).json({ error: cloneErr.message })
          targetProductId = clonedProduct.id

          await supabaseAdmin
            .from('supplier_prices')
            .delete()
            .eq('supplier_id', supplierId)
            .eq('product_id', productId)

          const { error: insertErr } = await supabaseAdmin
            .from('supplier_prices')
            .insert({
              supplier_id: supplierId,
              product_id: targetProductId,
              price_php: newPrice,
              unit: newUnit,
              stock_qty: stockQty === null ? null : stockQty,
              supplier_group,
              supplier_subgroup,
              active: newActive,
              updated_at: new Date().toISOString(),
            })
          if (insertErr) return res.status(500).json({ error: insertErr.message })
        } else {
          const updateProductPayload = {
            canonical_name: newName,
            default_unit: newUnit,
            category_id: newCategory,
            ...(includeMetadata ? metadata : {}),
          }
          const { error: updateProdErr } = await supabaseAdmin
            .from('products')
            .update(updateProductPayload)
            .eq('id', productId)
          if (updateProdErr) return res.status(500).json({ error: updateProdErr.message })

          const { error: updatePriceErr } = await supabaseAdmin
            .from('supplier_prices')
            .update({
              price_php: newPrice,
              unit: newUnit,
              stock_qty: stockQty === null ? null : stockQty,
              supplier_group,
              supplier_subgroup,
              active: newActive,
              updated_at: new Date().toISOString()
            })
            .eq('supplier_id', supplierId)
            .eq('product_id', productId)
          if (updatePriceErr) return res.status(500).json({ error: updatePriceErr.message })
        }

        const state = await buildSupplierProductsState(supplierId)
        return res.status(200).json({
          message: 'Product updated',
          state,
          product_id: targetProductId,
        })
      }

      return res.status(400).json({ error: `Unknown product action: ${action}` })
    }

    // ── PATCH /api/suppliers — supplier self-update ───────────────────────
    if (req.method === 'PATCH') {
      const auth = await requireAuth(req, res)
      if (!auth) return

      const orgMember = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
      if (!orgMember?.supplier_id) {
        return res.status(403).json({ error: 'No supplier account linked to this user' })
      }

      const body = req.body || {}
      const updates = {}
      for (const key of SUPPLIER_EDITABLE) {
        if (body[key] !== undefined) updates[key] = body[key]
      }
      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: 'No valid fields to update' })
      }
      updates.updated_at = new Date().toISOString()

      const { error } = await supabaseAdmin
        .from('suppliers')
        .update(updates)
        .eq('id', orgMember.supplier_id)

      if (error) return res.status(500).json({ error: error.message })
      return res.status(200).json({ message: 'Profile updated' })
    }

    // ── POST /api/suppliers — public supplier self-registration ──────────────
    if (req.method === 'POST') {
      const { name, category, city, region, contact_name, contact_email, contact_phone, description, years_in_business } = req.body || {}
      if (!name?.trim())          return res.status(400).json({ error: 'Business name is required' })
      if (!contact_email?.trim()) return res.status(400).json({ error: 'Contact email is required' })
      if (!contact_phone?.trim()) return res.status(400).json({ error: 'Contact phone is required' })
      if (!category?.trim())      return res.status(400).json({ error: 'Category is required' })

      const { data: existing } = await supabaseAdmin.from('suppliers').select('id').ilike('name', name.trim()).limit(1)
      if (existing?.length) return res.status(409).json({ error: 'A supplier with this name already exists.' })

      const { data: supplier, error: insErr } = await supabaseAdmin.from('suppliers').insert({
        name: name.trim(), category: category.trim(),
        city: city?.trim() || null, region: region?.trim() || null,
        contact_name: contact_name?.trim() || null,
        contact_email: contact_email.trim().toLowerCase(),
        contact_phone: contact_phone.trim(),
        description: description?.trim() || null,
        years_in_business: parseInt(years_in_business) || null,
        status: 'pending', active: false, plan: 'free', verified: false,
        trial_ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      }).select('id,name').single()

      if (insErr) return res.status(500).json({ error: insErr.message })

      const adminEmail = process.env.ADMIN_EMAIL || 'hello@costarax.com'
      sendEmail({ to: adminEmail, subject: `New supplier registration: ${name.trim()}`,
        html: `<p>New supplier pending approval: <strong>${name.trim()}</strong> (${category}) — ${contact_email}</p><p>Approve at <a href="https://costarax.com/app.html">costarax.com</a> → Admin → Manage Suppliers.</p>` }).catch(() => {})
      sendEmail({ to: contact_email.trim().toLowerCase(), subject: 'Your Costarax supplier application has been received',
        html: `<p>Hi ${contact_name || name.trim()},</p><p>Thank you for registering <strong>${name.trim()}</strong>. We'll review your application within 1–2 business days.</p><p>— The Costarax Team</p>` }).catch(() => {})

      return res.status(201).json({ message: 'Application received. You will be contacted within 1–2 business days.', id: supplier.id })
    }

    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' })

    const token = req.headers.authorization?.replace('Bearer ', '')
    const user = await verifyToken(token)
    if (!user) return res.status(401).json({ error: 'Unauthorized' })

    // ── 1) Supplier self lookup (own record regardless of approval state) ─
    if (req.query?.mine === '1') {
      const orgMember = await resolveSupplierMembership(supabaseAdmin, user.id, user.email)
      if (!orgMember?.supplier_id) return res.status(404).json({ error: 'No supplier linked to this user' })

      let supplier = null
      let ownErr = null
      // Try with subscription_plan; fall back if column missing
      {
        const r = await supabaseAdmin
          .from('suppliers')
          .select('id,name,category,categories,tagline,city,region,minimum_order_php,rating,review_count,verified,active,vat_registered,payment_terms,credit_terms,plan,subscription_plan,contact_name,contact_phone,contact_email,delivery_days,lead_time_days,cold_chain,years_in_business,price_validity_days,sample_available,delivery_areas,description,certifications,logo_url,status,trial_ends_at')
          .eq('id', orgMember.supplier_id)
          .maybeSingle()
        if (r.error && /subscription_plan/i.test(r.error.message || '')) {
          const fb = await supabaseAdmin
            .from('suppliers')
            .select('id,name,category,categories,tagline,city,region,minimum_order_php,rating,review_count,verified,active,vat_registered,payment_terms,credit_terms,plan,contact_name,contact_phone,contact_email,delivery_days,lead_time_days,cold_chain,years_in_business,price_validity_days,sample_available,delivery_areas,description,certifications,logo_url,status,trial_ends_at')
            .eq('id', orgMember.supplier_id)
            .maybeSingle()
          ownErr = fb.error
          supplier = fb.data ? { ...fb.data, subscription_plan: 'basic' } : null
        } else {
          ownErr = r.error
          supplier = r.data ? { ...r.data, subscription_plan: r.data.subscription_plan || 'basic' } : null
        }
      }

      if (ownErr) return res.status(500).json({ error: ownErr.message })
      if (!supplier) return res.status(404).json({ error: 'Supplier record not found' })
      const { data: subscription, error: subErr } = await supabaseAdmin
        .from('subscriptions')
        .select('status,current_period_end')
        .eq('supplier_id', supplier.id)
        .maybeSingle()
      if (subErr) return res.status(500).json({ error: subErr.message })
      return res.status(200).json({ ...supplier, ...supplierEntitlement(supplier, subscription) })
    }

    // ── 2) Suppliers (active + approved) ─────────────────────────────────
    // Include subscription_plan so the buyer-side can rank corporate > pro >
    // basic and surface "Featured" / "Premium" badges. Falls back gracefully
    // when the column hasn't been migrated yet.
    const { data: suppliers, error } = await supabaseAdmin
      .from('suppliers')
      .select('id,name,category,tagline,city,region,minimum_order_php,rating,review_count,verified,plan,subscription_plan,active,vat_registered,cold_chain,years_in_business,logo_url')
      .eq('active', true)
      .eq('status', 'approved')

    if (error) {
      const msg = error.message || ''
      // subscription_plan column missing — retry without it (default to basic)
      if (/subscription_plan/i.test(msg)) {
        const r = await supabaseAdmin.from('suppliers')
          .select('id,name,category,tagline,city,region,minimum_order_php,rating,review_count,verified,plan,active,vat_registered,cold_chain,years_in_business,logo_url')
          .eq('active', true).eq('status', 'approved')
        if (r.error) {
          if (/column .*logo_url.* does not exist|Could not find/i.test(r.error.message || '')) {
            const r2 = await supabaseAdmin.from('suppliers')
              .select('id,name,category,tagline,city,region,minimum_order_php,rating,review_count,verified,plan,active,vat_registered,cold_chain,years_in_business')
              .eq('active', true).eq('status', 'approved')
            if (r2.error) return res.status(500).json({ error: r2.error.message })
            return respond(res, (r2.data || []).map(s => ({ ...s, subscription_plan: 'basic' })))
          }
          return res.status(500).json({ error: r.error.message })
        }
        return respond(res, (r.data || []).map(s => ({ ...s, subscription_plan: 'basic' })))
      }
      // Fall back to a leaner select if logo_url column doesn't exist yet
      if (/column .*logo_url.* does not exist|Could not find/i.test(msg)) {
        const r = await supabaseAdmin.from('suppliers')
          .select('id,name,category,tagline,city,region,minimum_order_php,rating,review_count,verified,plan,subscription_plan,active,vat_registered,cold_chain,years_in_business')
          .eq('active', true).eq('status', 'approved')
        if (r.error) return res.status(500).json({ error: r.error.message })
        return respond(res, (r.data || []).map(s => ({ ...s, subscription_plan: s.subscription_plan || 'basic' })))
      }
      return res.status(500).json({ error: error.message })
    }

    return respond(res, (suppliers || []).map(s => ({ ...s, subscription_plan: s.subscription_plan || 'basic' })))
  } catch (fatalErr) {
    console.error('[suppliers] Unhandled error:', fatalErr.message)
    return res.status(500).json({ error: 'Internal server error', detail: fatalErr.message })
  }
}

async function respond(res, suppliers) {
  if (suppliers.length === 0) {
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120')
    return res.status(200).json([])
  }
  const ids = suppliers.map(s => s.id)

  // ── 2) Aggregations in parallel ────────────────────────────────────────
  let [reviewsRes, quotesRes, pricesRes] = await Promise.all([
    supabaseAdmin.from('reviews')
      .select('supplier_id, rating, order_rating, delivery_rating')
      .in('supplier_id', ids),
    supabaseAdmin.from('quote_requests')
      .select('supplier_id, status, created_at, replied_at')
      .in('supplier_id', ids),
    supabaseAdmin.from('supplier_prices')
      .select('supplier_id,product_id,price_php,supplier_group,supplier_subgroup,products(id,canonical_name,default_unit,category_id)')
      .in('supplier_id', ids).eq('active', true)
  ])
  if (pricesRes.error && /supplier_group|supplier_subgroup/i.test(pricesRes.error.message || '')) {
    pricesRes = await supabaseAdmin.from('supplier_prices')
      .select('supplier_id,product_id,price_php,products(id,canonical_name,default_unit,category_id)')
      .in('supplier_id', ids).eq('active', true)
  }
  if (pricesRes.error) return res.status(500).json({ error: pricesRes.error.message })

  // ── 3) Per-supplier stats ────────────────────────────────────────────
  const stats = {}
  ids.forEach(id => {
    stats[id] = {
      reviewCount: 0, ratingSum: 0,
      totalQuotes: 0, sent: 0, replied: 0, confirmed: 0, fulfilled: 0, cancelled: 0,
      replyTimesMs: []
    }
  })
  ;(reviewsRes.data || []).forEach(r => {
    const st = stats[r.supplier_id]; if (!st) return
    st.reviewCount++
    const avg = r.rating != null ? Number(r.rating)
      : ((Number(r.order_rating || 0) + Number(r.delivery_rating || 0)) / 2)
    st.ratingSum += avg
  })
  ;(quotesRes.data || []).forEach(q => {
    const st = stats[q.supplier_id]; if (!st) return
    st.totalQuotes++
    if (q.status === 'sent')      st.sent++
    if (['replied','confirmed','fulfilled'].includes(q.status)) st.replied++
    if (q.status === 'confirmed' || q.status === 'fulfilled')    st.confirmed++
    if (q.status === 'fulfilled') st.fulfilled++
    if (q.status === 'cancelled') st.cancelled++
    if (q.replied_at && q.created_at) {
      const ms = new Date(q.replied_at).getTime() - new Date(q.created_at).getTime()
      if (ms > 0 && ms < 30 * 24 * 60 * 60 * 1000) st.replyTimesMs.push(ms)
    }
  })

  const priceMap = {}
  ;(pricesRes.data || []).forEach(p => {
    if (!priceMap[p.supplier_id]) priceMap[p.supplier_id] = []
    priceMap[p.supplier_id].push({
      product_id: p.product_id,
      product_name: p.products?.canonical_name,
      product_unit: p.products?.default_unit,
      product_category: p.products?.category_id,
      price_php: p.price_php,
      supplier_group: p.supplier_group,
      supplier_subgroup: p.supplier_subgroup
    })
  })

  // ── 4) Composite score per supplier (0-100) ──────────────────────────
  const result = suppliers.map(s => {
    const st = stats[s.id] || {}
    const reviewCount = st.reviewCount || 0
    const avgRating = reviewCount > 0 ? st.ratingSum / reviewCount : Number(s.rating) || 0
    const total = st.totalQuotes || 0
    const replyRate    = total > 0 ? st.replied / total : null
    const fulfillRate  = (st.confirmed + st.fulfilled) > 0 ? st.fulfilled / (st.confirmed + st.fulfilled) : null
    const cancelRate   = total > 0 ? st.cancelled / total : null
    const avgReplyHours = st.replyTimesMs.length
      ? (st.replyTimesMs.reduce((a, b) => a + b, 0) / st.replyTimesMs.length) / 3.6e6
      : null

    // Score components — see scoreBreakdown in the response
    const components = {}
    const confidence = Math.min(1, reviewCount / 20)
    components.rating       = Math.round((avgRating / 5) * 35 * (0.4 + 0.6 * confidence) * 10) / 10
    components.replyRate    = (replyRate != null && total >= 3) ? Math.round(replyRate * 15 * 10) / 10 : 0
    components.fulfillRate  = (fulfillRate != null && (st.confirmed + st.fulfilled) >= 1) ? Math.round(fulfillRate * 15 * 10) / 10 : 0
    components.cancelPenalty = cancelRate != null ? Math.round(Math.max(0, 10 - cancelRate * 30) * 10) / 10 : 0
    if (avgReplyHours != null) {
      components.replySpeed = avgReplyHours < 4 ? 5 : avgReplyHours < 12 ? 3 : avgReplyHours < 24 ? 1 : 0
    } else {
      components.replySpeed = 0
    }
    components.trust =
      (s.verified ? 4 : 0) +
      (s.cold_chain ? 3 : 0) +
      (s.vat_registered ? 2 : 0) +
      ((Number(s.years_in_business) || 0) >= 3 ? 1 : 0)
    components.activity = Math.round(Math.min(1, total / 50) * 5 * 10) / 10
    components.reviewVolume = Math.min(5, reviewCount * 0.5)

    const score = Math.round(Math.max(0, Math.min(100,
      components.rating + components.replyRate + components.fulfillRate +
      components.cancelPenalty + components.replySpeed + components.trust +
      components.activity + components.reviewVolume
    )))

    let grade
    if (score >= 85)      grade = 'A'
    else if (score >= 70) grade = 'B'
    else if (score >= 55) grade = 'C'
    else if (score >= 40) grade = 'D'
    else                  grade = 'E'

    return {
      ...s,
      location: [s.city, s.region].filter(Boolean).join(', '),
      prices: priceMap[s.id] || [],
      metrics: {
        score, grade,
        reviewCount,
        avgRating: Number(avgRating.toFixed(2)),
        totalQuotes: total,
        replyRate:        replyRate        != null ? Number(replyRate.toFixed(3))        : null,
        fulfillRate:      fulfillRate      != null ? Number(fulfillRate.toFixed(3))      : null,
        cancellationRate: cancelRate       != null ? Number(cancelRate.toFixed(3))       : null,
        avgReplyHours:    avgReplyHours    != null ? Number(avgReplyHours.toFixed(1))    : null,
        fulfilledOrders:  st.fulfilled,
        confirmedOrders:  st.confirmed,
        breakdown: components
      }
    }
  })

  // Sort: highest score first, then by avg rating
  result.sort((a, b) => (b.metrics.score - a.metrics.score) || (b.metrics.avgRating - a.metrics.avgRating))

  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120')
  return res.status(200).json(result)
}

async function buildSupplierProductsState(supplierId) {
  const priceRows = await fetchSupplierPriceRows(supplierId)

  const productIds = [...new Set((priceRows || []).map(p => p.product_id).filter(Boolean))]
  const productMap = productIds.length > 0 ? await fetchProductsByIds(productIds) : {}

  const collapseRows = rows => {
    const deduped = new Map()
    ;(rows || []).forEach(row => {
      const product = productMap[row.product_id] || null
      const key = [
        (product?.canonical_name || row.product_id || '').trim().toLowerCase(),
        (row.unit || product?.default_unit || '').trim().toLowerCase(),
        row.active === false ? 'hidden' : 'active',
      ].join('__')

      const existing = deduped.get(key)
      if (!existing) {
        deduped.set(key, row)
        return
      }

      const existingTs = existing.updated_at ? new Date(existing.updated_at).getTime() : 0
      const currentTs = row.updated_at ? new Date(row.updated_at).getTime() : 0
      const keepCurrent = currentTs >= existingTs
      if (keepCurrent) deduped.set(key, row)
    })
    return Array.from(deduped.values())
  }

  const enrich = rows => collapseRows(rows).map(r => ({ ...r, products: productMap[r.product_id] || null }))
  const uploadHistory = await loadUploadHistoryForSupplier(supplierId)

  return {
    supplier_id: supplierId,
    active: enrich((priceRows || []).filter(r => r.active !== false)),
    hidden: enrich((priceRows || []).filter(r => r.active === false)),
    upload_history: uploadHistory,
  }
}

async function loadUploadHistoryForSupplier(supplierId) {
  const { data, error } = await supabaseAdmin
    .from('price_list_uploads')
    .select('id,file_name,status,ai_summary,created_at')
    .eq('supplier_id', supplierId)
    .order('created_at', { ascending: false })
    .limit(20)

  if (error) throw new Error(error.message)

  return (data || []).map(u => {
    let summary = {}
    try { summary = JSON.parse(u.ai_summary || '{}') } catch (_) {}
    return {
      id: u.id,
      file_name: u.file_name || 'price-list',
      status: u.status || 'uploaded',
      created_at: u.created_at,
      products_matched: summary.matched ?? null,
      products_extracted: summary.extracted ?? null,
      anomaly_count: summary.anomalies ?? 0,
      anomaly_details: summary.anomaly_details ?? [],
    }
  })
}

function isUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

function normalizeUuidArray(input) {
  const items = Array.isArray(input) ? input : [input]
  return [...new Set(items.filter(isUuid))]
}
