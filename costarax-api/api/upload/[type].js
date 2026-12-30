// ──────────────────────────────────────────────────────────────────────────
// Unified upload dispatcher.
//
// Vercel Hobby plan caps deployments at 12 Serverless Functions. We were at
// 16. Consolidating the four /api/upload/* endpoints into a single dynamic
// route gets us back under the limit. The browser keeps calling the same
// URLs (/api/upload/price-list, /api/upload/supplier-logo, …) — Vercel just
// routes them all to this file with the segment exposed as req.query.type.
// ──────────────────────────────────────────────────────────────────────────

const https = require('https')
const fs = require('fs')
const { formidable } = require('formidable')
const Anthropic = require('@anthropic-ai/sdk')
const pdfParse = require('pdf-parse')
const { supabaseAdmin, requireAuth } = require('../../lib/supabase-admin')
const { applyCors } = require('../../lib/cors')
const { resolveSupplierMembership } = require('../../lib/user-context')
const { projectCatalogSizeAfterUpload } = require('../../lib/upload-mode')
const { pruneUnreferencedProducts } = require('../../lib/orphan-products')
const { fillMissingComparisonKeys } = require('../../lib/comparison-key')
const { enforce, clientIp } = require('../../lib/rate-limit')
const { verifyUploadToken } = require('../../lib/access-request-upload-token')
const crypto = require('crypto')

exports.config = { api: { bodyParser: false } }

module.exports = async (req, res) => {
  try {
    if (applyCors(req, res, { methods: 'POST,OPTIONS' })) return
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

    const type = req.query.type
    switch (type) {
      case 'price-list':          return handlePriceList(req, res)
      case 'access-request-doc':  return handleAccessRequestDoc(req, res)
      case 'supplier-logo':       return handleSupplierLogo(req, res)
      case 'product-image':       return handleProductImage(req, res)
      default:
        return res.status(404).json({ error: `Unknown upload type: ${type}` })
    }
  } catch (fatalErr) {
    console.error('[upload dispatcher] Unhandled error:', fatalErr.message)
    return res.status(500).json({ error: 'Internal server error', detail: fatalErr.message })
  }
}

// ── Helper: read raw JSON body when bodyParser is off ─────────────────────
async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (e) { reject(new Error('Invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

const PRODUCT_METADATA_COLUMNS = [
  'producer',
  'brand',
  'cut_type',
  'grade_spec',
  'origin_series',
  'form_factor',
  'pack_weight',
]
const SUPABASE_IN_CHUNK = 200
const SUPABASE_WRITE_CHUNK = 200
const SUPABASE_PAGE_SIZE = 1000

function chunkArray(items, size = SUPABASE_IN_CHUNK) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

async function fetchAllActiveCatalogProducts(includeMatchKey = false) {
  const cols = includeMatchKey ? 'id, canonical_name, default_unit, match_key' : 'id, canonical_name, default_unit'
  const rows = []
  let from = 0
  while (true) {
    const to = from + SUPABASE_PAGE_SIZE - 1
    const { data, error } = await supabaseAdmin
      .from('products')
      .select(cols)
      .eq('active', true)
      .range(from, to)
    if (error) throw new Error(error.message)
    if (data?.length) rows.push(...data)
    if (!data || data.length < SUPABASE_PAGE_SIZE) break
    from += SUPABASE_PAGE_SIZE
  }
  return rows
}

async function fetchAllActiveSupplierPriceRows(supplierId) {
  if (!supplierId) return []
  const rows = []
  let from = 0
  while (true) {
    const to = from + SUPABASE_PAGE_SIZE - 1
    const { data, error } = await supabaseAdmin
      .from('supplier_prices')
      .select('product_id')
      .eq('supplier_id', supplierId)
      .eq('active', true)
      .range(from, to)
    if (error) throw new Error(error.message)
    if (data?.length) rows.push(...data)
    if (!data || data.length < SUPABASE_PAGE_SIZE) break
    from += SUPABASE_PAGE_SIZE
  }
  return rows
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

const { matchKey } = require('../../lib/product-index')

let _productMatchKeySupported = null
async function productMatchKeySupported() {
  if (_productMatchKeySupported !== null) return _productMatchKeySupported
  const { error } = await supabaseAdmin.from('products').select('id, match_key').limit(1)
  _productMatchKeySupported = !error
  return _productMatchKeySupported
}

// Identity key used for in-memory dedup + idLookup. match_key when the column
// exists (collapses synonyms), else the legacy lowercased name. Unit = part of SKU.
function productKey(name, unit, useMK) {
  const u = (unit || 'kg').toLowerCase().trim()
  return (useMK ? matchKey(name) : String(name || '').toLowerCase()) + '__' + u
}

function titleCaseWords(s) {
  return String(s || '').replace(/\b\w/g, c => c.toUpperCase()).trim()
}

// ── Product category taxonomy — single source of truth ─────────────────────
// 8 canonical buckets, IDENTICAL to the buyer-facing search filter (`CATS` in
// the SPA files) so a "dairy" product is filterable under the Dairy chip, a
// "cleaning" product under Cleaning, etc. Keeping upload + search on one
// taxonomy is the whole point: categorise once, filter everywhere.
// Keep in sync with `const CATS` in app.html / supplier.html / buyer.html.
const CANON_CATS = ['meat', 'seafood', 'produce', 'dairy', 'dry', 'beverages', 'cleaning', 'packaging']

// Strip diacritics + lowercase so Italian/Spanish terms match regardless of
// accents (caffè→caffe, baccalà→baccala, jalapeño→jalapeno).
function deburr(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
}

// Whole-word category regexes. Whole-word (\b…\b) avoids prefix false positives
// (e.g. "butter" must not swallow "butternut squash"); plural / inflected forms
// are therefore listed explicitly across EN / Tagalog (TL) / Italian (IT).
const CAT_RX = {
  dairy:     /\b(milk|cheese|cheeses|formaggi|formaggio|latticini|gatas|keso|yogurt|yoghurt|butter|mantikilya|sour cream|heavy cream|whipping cream|cream cheese|panna|mozzarella|mozzarelle|burrata|mascarpone|ricotta|parmesan|parmigiano|grana|pecorino|gorgonzola|provolone|scamorza|stracchino|taleggio|fontina|gouda|cheddar|brie|camembert|feta|gelato|condensed milk|evaporated milk|condensada|kremang)\b/,
  meat:      /\b(beef|manzo|pork|maiale|chicken|pollo|poultry|lamb|agnello|veal|vitello|duck|turkey|goat|meat|meats|carne|carni|brisket|tenderloin|loin|chuck|rib|ribs|wagyu|tomahawk|striploin|strip loin|sirloin|ribeye|rib eye|steak|steaks|cube roll|t-bone|porterhouse|rump|rack|short loin|short rib|hanger|skirt|flank|filet|fillet|liempo|kasim|baboy|baka|manok|itik|lechon|salami|salame|salumi|chorizo|pancetta|guanciale|speck|prosciutto|jamon|bacon|ham|sausage|sausages|wurstel|longganisa|spam|hotdog|frank|patty|nugget|mortadella|bresaola|coppa)\b/,
  seafood:   /\b(fish|fishes|isda|pesce|seafood|shrimp|shrimps|prawn|prawns|gambero|gamberi|gamberetti|scampi|squid|calamari|calamaro|seppia|seppie|pusit|crab|crabs|alimasag|alimango|lobster|salmon|salmone|tuna|tonno|tilapia|bangus|milkfish|galunggong|lapu-lapu|grouper|maya-maya|snapper|branzino|orata|merluzzo|baccala|mackerel|sardine|sardines|herring|anchovy|acciughe|cod|haddock|catfish|hito|dilis|tahong|mussel|mussels|cozze|vongole|oyster|oysters|talaba|hipon|sugpo|kalamares|scallop|scallops|abalone|polpo|seaweed|nori|wakame|kani)\b/,
  produce:   /\b(vegetable|vegetables|verdura|verdure|veg|gulay|fruit|fruits|frutta|prutas|salad|herb|herbs|mushroom|mushrooms|funghi|tomato|tomatoes|pomodori|cabbage|onion|onions|cipolle|potato|potatoes|patate|carrot|carrots|lettuce|garlic|ginger|chili|cucumber|eggplant|aubergine|squash|zucchini|zucchine|spinach|kale|broccoli|cauliflower|asparagus|corn|peas|sprout|leek|celery|radish|turnip|beetroot|avocado|apple|apples|banana|mango|papaya|orange|oranges|lemon|lime|pineapple|watermelon|melon|grape|grapes|berry|berries|egg|eggs|itlog|niyog|kamatis|sibuyas|bawang|luya|sili|patatas|kalabasa|repolyo|kangkong|pechay|ampalaya|talong|sayote|basil|basilico|rucola|arugula|radicchio)\b/,
  beverages: /\b(drink|drinks|inumin|juice|juices|water|tubig|acqua|soda|softdrink|soft drink|beverage|beverages|bibite|beer|serbesa|wine|wines|vino|vini|alcohol|alak|whiskey|whisky|vodka|rum|gin|tequila|liqueur|liquor|spirit|cocktail|champagne|prosecco|cola|sprite|fanta|gatorade|energy drink|smoothie|shake|succo|succhi|spremuta|spremute|aranciata)\b/,
  cleaning:  /\b(detergent|detergents|detergente|detergenti|detersivo|detersivi|soap|sabon|sapone|bleach|candeggina|disinfectant|disinfettante|sanitizer|sanitiser|sanitising|igienizzante|cleaner|cleaning|degreaser|dishwash|dishwashing|janitorial|hand wash|tissue|tissues|napkin|napkins|toilet|mop|sponge|scourer|glove|gloves)\b/,
  packaging: /\b(box|boxes|bag|bags|container|containers|tray|trays|packaging|imballaggio|wrap|wrapper|foil|cling|plastic|aluminum|aluminium|cup|cups|plate|plates|straw|straws|utensil|cutlery|posate|kahon|sako|supot|baso|plato|pakete|clamshell|takeout|take-out)\b/,
  dry:       /\b(rice|riso|bigas|flour|farina|harina|oil|oils|olio|oli|sugar|asukal|zucchero|salt|asin|sale|sauce|sauces|salsa|salse|sugo|sughi|vinegar|aceto|suka|canned|conserva|conserve|spice|spices|spezie|pepper|coffee|caffe|kape|tea|noodle|noodles|pasta|paste|spaghetti|penne|fusilli|conchiglie|farfalle|rigatoni|maccheroni|macaroni|lasagna|lasagne|gnocchi|risotto|polenta|passata|pomodoro|pelati|pesto|olive|olives|dried|powder|cereal|grain|grains|legume|legumi|lentil|lenticchie|chickpea|ceci|fagioli|beans|sotanghon|miki|bihon|misua|pancit|kakao|chocolate|cioccolato|cocoa|honey|miele|pulot|toyo|patis|gata|mantika)\b/,
}
const CAT_ORDER = ['dairy', 'meat', 'seafood', 'produce', 'beverages', 'cleaning', 'packaging', 'dry']

// Map a supplier-provided category LABEL (EN / TL / IT / common foodservice
// department names) onto one of CANON_CATS. The supplier's own label is usually
// more reliable than guessing from a foreign / abbreviated product name, so
// callers try this first. Returns null when nothing matches so the caller can
// fall back to inferCategory(name).
function normalizeCategoryLabel(raw) {
  if (!raw) return null
  const c = deburr(raw).replace(/[^a-z0-9\s&/-]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!c) return null
  if (CANON_CATS.includes(c)) return c
  // A few label-only aliases the per-word regexes don't carry.
  if (/\b(deli|charcuterie|cold cut|cured)\b/.test(c)) return 'meat'
  if (/\b(grocery|pantry|staple|dry goods|condiment|baking)\b/.test(c)) return 'dry'
  if (/\b(disposable|disposables|non[- ]?food|supplies)\b/.test(c)) return 'packaging'
  if (/\b(sanitation|hygiene|pulizia)\b/.test(c)) return 'cleaning'
  for (const cat of CAT_ORDER) if (CAT_RX[cat].test(c)) return cat
  return null
}

// Infer a category from a product NAME. dairy is tested BEFORE dry so
// cheeses / creams don't fall into the dry bucket. Always returns a value.
function inferCategory(name) {
  const n = deburr(name)
  for (const cat of CAT_ORDER) if (CAT_RX[cat].test(n)) return cat
  return 'dry' // broadest catch-all bucket
}

function inferStructuredProductMeta(rawName, unit, explicit = {}) {
  const raw = String(rawName || '').replace(/\s+/g, ' ').trim()
  const safeUnit = String(unit || '').trim() || 'kg'
  const CUT_PATTERNS = [
    ['Tenderloin', /tenderloin/i],
    ['Striploin', /strip\s*loin|striploin/i],
    ['Ribeye', /rib\s*eye|ribeye/i],
    ['Cube Roll', /cube\s*roll/i],
    ['Sirloin', /sirloin/i],
    ['Short Loin', /short\s*loin/i],
    ['Porterhouse', /porterhouse/i],
    ['T-Bone', /\bt[\s-]?bone\b/i],
    ['Tomahawk', /tomahawk/i],
    ['Butter', /\bbutter\b/i],
    ['Salami', /\bsalami\b/i],
    ['Cheese', /\bcheese\b/i],
    ['Wagyu', /\bwagyu\b/i],
  ]
  const cutMatch = CUT_PATTERNS.find(([, rx]) => rx.test(raw))
  let inferredBrand = null
  let inferredProducer = null
  if (cutMatch) {
    const idx = raw.search(cutMatch[1])
    if (idx > 0) {
      inferredBrand = raw.slice(0, idx).replace(/[|,-]\s*$/, '').trim()
    }
  }
  const producerMatch = raw.match(/\b(?:ohmi|mayura|sanchoku|minerva|creek\s*farm|point reyes|aguila gourmet meats|fidm reserve|vega sotuelamos|basiron)\b/i)
  if (producerMatch?.[0]) inferredProducer = titleCaseWords(producerMatch[0])
  const gradeParts = []
  const addGrade = (m) => { if (m && !gradeParts.includes(m[0].trim())) gradeParts.push(m[0].trim()) }
  addGrade(raw.match(/\bA\d\b/i))
  addGrade(raw.match(/\b(?:grade|marble(?:\s+grade|\s+score)?|ms|mb)\s*[- ]?\d+(?:\s*[-/]\s*\d+)?(?:\s*plus)?\b/i))
  addGrade(raw.match(/\bgrass\s*fed\b/i))
  addGrade(raw.match(/\bgrain\s*fed\b/i))
  addGrade(raw.match(/\bfullblood\b/i))
  const pack = raw.match(/\b\d+(?:\.\d+)?(?:\s*-\s*\d+(?:\.\d+)?)?\s*(?:kg|g|lb|oz)\s*\/\s*(?:slab|pc|pack|case|box|tray|roll|bag|carton)\b/i)?.[0] || null
  const formBits = []
  ;['halves','half','bone in','bone-in','boneless','roll','slab','whole','block','sliced','center cut','center-cut'].forEach(token => {
    const rx = new RegExp(`\\b${token.replace('-', '[- ]?')}\\b`, 'i')
    if (rx.test(raw)) formBits.push(titleCaseWords(token))
  })
  const origin = raw.match(/\b(?:black\s*angus|f1\s*wagyu|irish|milano|australian|japanese|american)\b/i)?.[0] || null
  return {
    producer: explicit.producer || inferredProducer || inferredBrand || null,
    brand: explicit.brand || inferredBrand || inferredProducer || null,
    cut_type: explicit.cut_type || explicit.cut || (cutMatch ? cutMatch[0] : null),
    grade_spec: explicit.grade_spec || explicit.grade || (gradeParts.length ? gradeParts.join(' · ') : null),
    origin_series: explicit.origin_series || explicit.origin || (origin ? titleCaseWords(origin) : null),
    form_factor: explicit.form_factor || explicit.form || (formBits.length ? formBits.join(' · ') : null),
    pack_weight: explicit.pack_weight || explicit.pack || pack || null,
    default_unit: safeUnit,
  }
}

// ── Full CSV/TSV tokenizer (handles quoted fields with embedded newlines) ───
// Returns an array of rows, each row an array of cell strings.
// Critical: newlines inside quoted fields must NOT end a row. SheetJS
// (and Excel) preserve in-cell newlines this way, so splitting by '\n'
// before tokenizing corrupts multi-line cells.
function parseCsvAll(text, sep) {
  const rows = []
  let row = []
  let cur = ''
  let inQ = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++ }
        else inQ = false
      } else {
        cur += c
      }
    } else {
      if (c === '"') {
        inQ = true
      } else if (c === sep) {
        row.push(cur.trim()); cur = ''
      } else if (c === '\n' || c === '\r') {
        // End row only outside quotes; collapse \r\n into one terminator
        if (c === '\r' && text[i + 1] === '\n') i++
        row.push(cur.trim()); cur = ''
        if (row.some(v => v.length > 0)) rows.push(row)
        row = []
      } else {
        cur += c
      }
    }
  }
  if (cur.length > 0 || row.length > 0) {
    row.push(cur.trim())
    if (row.some(v => v.length > 0)) rows.push(row)
  }
  return rows
}

// ── Direct parser for Costarax price-list template (CSV or TSV) ─────────────
// Detects the header row and parses without calling the AI.
// Returns null if the text does not match the template format.
function parseCostaraxTemplate(text, supplierName) {
  if (!text || text.length < 20) return null
  const sep = text.indexOf('\t') > 0 && text.indexOf('\t') < text.indexOf('\n') ? '\t' : ','
  const rows = parseCsvAll(text, sep)
  if (rows.length < 2) return null

  const headers = rows[0].map(h => (h || '').toLowerCase().replace(/\s+/g, '_'))
  // Column aliases — accept English (the canonical template) and
  // Filipino/Tagalog so Filipino-only suppliers can fill in the template
  // without translating headers. The backend semantics are unchanged.
  const isHeader = (h, aliases) => aliases.includes(h)
  const HDR = {
    product_name: ['product_name', 'name', 'item', 'item_name', 'product', 'products', 'goods', 'particulars', 'item_description', 'pangalan_ng_produkto', 'pangalan', 'produkto'],
    unit:         ['unit', 'units', 'uom', 'u/m', 'u_m', 'measure', 'yunit'],
    price_php:    ['price_php', 'price', 'cost', 'unit_price', 'price/unit', 'price_per_unit', 'selling_price', 'srp', 'amount', 'price_(php)', 'presyo', 'presyo_kada', 'halaga'],
    brand:        ['brand', 'producer', 'manufacturer', 'make', 'supplier_brand', 'marca', 'marka', 'tatak'],
    category:     ['category', 'cat', 'type', 'classification', 'food_category', 'kategorya', 'kategoriya', 'uri'],
    supplier_group: ['supplier_group', 'supplier_category', 'price_list_group'],
    supplier_subgroup: ['supplier_subgroup', 'supplier_sub_category', 'price_list_subgroup'],
    pack_size:    ['pack_size', 'pack', 'packing', 'packaging', 'size', 'pack_weight', 'net_weight', 'weight', 'sukat_ng_pakete', 'pakete', 'laman', 'nilalaman'],
    grade:        ['grade', 'quality', 'class', 'grado', 'kalidad', 'grade_class'],
    origin:       ['origin', 'source', 'country', 'country_of_origin', 'provenance', 'pinagmulan', 'bansang_pinagmulan'],
    cut_type:     ['cut', 'cut_type', 'part', 'portion', 'parte', 'hiwa'],
    stock_qty:    ['stock_qty', 'stock', 'qty', 'quantity', 'inventory', 'available', 'on_hand', 'qty_available', 'available_stock', 'stok', 'dami', 'bilang'],
    moq:          ['moq', 'min_order', 'minimum_order', 'min_qty', 'minimum', 'mq', 'pinakamababang_order'],
    notes:        ['notes', 'note', 'comments', 'remarks', 'remark', 'details', 'description', 'tala', 'paalala', 'puna']
  }
  const nameIdx  = headers.findIndex(h => isHeader(h, HDR.product_name))
  const priceIdx = headers.findIndex(h => isHeader(h, HDR.price_php))
  if (nameIdx === -1 || priceIdx === -1) return null  // not our template

  const unitIdx     = headers.findIndex(h => isHeader(h, HDR.unit))
  const stockIdx    = headers.findIndex(h => isHeader(h, HDR.stock_qty))
  const notesIdx    = headers.findIndex(h => isHeader(h, HDR.notes))
  const brandIdx    = headers.findIndex(h => isHeader(h, HDR.brand))
  const categoryIdx = headers.findIndex(h => isHeader(h, HDR.category))
  const supplierGroupIdx = headers.findIndex(h => isHeader(h, HDR.supplier_group))
  const supplierSubgroupIdx = headers.findIndex(h => isHeader(h, HDR.supplier_subgroup))
  const packSizeIdx = headers.findIndex(h => isHeader(h, HDR.pack_size))
  const gradeIdx    = headers.findIndex(h => isHeader(h, HDR.grade))
  const originIdx   = headers.findIndex(h => isHeader(h, HDR.origin))
  const cutIdx      = headers.findIndex(h => isHeader(h, HDR.cut_type))

  // Category logic lives at module scope (normalizeCategoryLabel / inferCategory)
  // so the AI and commit save paths share the exact same taxonomy.

  const items = []
  // Track (canonical, unit) occurrences so we can disambiguate true duplicates
  // by appending " (2)", " (3)", … When a supplier lists the same product +
  // unit twice with different prices, we treat each occurrence as a distinct
  // catalog entry rather than letting collapsePriceRows silently drop one.
  // seenPriceKey additionally captures the price so a row that is identical in
  // EVERY field (name + unit + price) is skipped as a true duplicate instead of
  // spawning a phantom " (2)" product.
  const seenKeyCount = new Map()
  const seenPriceKey = new Set()
  for (let i = 1; i < rows.length; i++) {
    const cells = rows[i]
    // Normalise multi-line cell content: collapse embedded newlines into a single space
    const rawName = ((cells[nameIdx] || '').replace(/\s+/g, ' ')).trim()
    const priceStr = ((cells[priceIdx] || '').replace(/,/g, '').replace(/\s+/g, ' ')).trim()
    const price = parseFloat(priceStr)
    if (!rawName || !isFinite(price) || price <= 0) continue

    const unit = unitIdx >= 0 ? (cells[unitIdx] || '').replace(/\s+/g, ' ').trim() || 'kg' : 'kg'
    const stockRaw = stockIdx >= 0 ? (cells[stockIdx] || '').trim() : ''
    const notes = notesIdx >= 0 ? (cells[notesIdx] || '').replace(/\s+/g, ' ').trim() : ''
    const brandRaw    = brandIdx    >= 0 ? (cells[brandIdx]    || '').replace(/\s+/g, ' ').trim() : ''
    const categoryRaw = categoryIdx >= 0 ? (cells[categoryIdx] || '').trim() : ''
    const supplierGroup = supplierGroupIdx >= 0 ? normalizeSupplierLabel(cells[supplierGroupIdx]) : null
    const supplierSubgroup = supplierSubgroupIdx >= 0 ? normalizeSupplierLabel(cells[supplierSubgroupIdx]) : null
    const packSize    = packSizeIdx >= 0 ? (cells[packSizeIdx] || '').replace(/\s+/g, ' ').trim() : ''
    const gradeRaw    = gradeIdx    >= 0 ? (cells[gradeIdx]    || '').replace(/\s+/g, ' ').trim() : ''
    const originRaw   = originIdx   >= 0 ? (cells[originIdx]   || '').replace(/\s+/g, ' ').trim() : ''
    const cutRaw      = cutIdx      >= 0 ? (cells[cutIdx]      || '').replace(/\s+/g, ' ').trim() : ''

    const stockN = parseFloat(stockRaw)
    const stock = stockRaw === '' ? null : (isFinite(stockN) && stockN >= 0 ? stockN : null)

    // Build canonical name:
    //   1. Prefer the explicit `brand` column if the supplier filled it.
    //   2. Fall back to the legacy behaviour of treating a short
    //      notes value as a brand (backwards compat with old templates
    //      that didn't have a brand column).
    let brand = brandRaw || null
    if (!brand && notes && notes.length > 0 && notes.length < 40 && /^[A-Za-z0-9]/.test(notes)) {
      brand = notes
    }
    let canonical = rawName
    if (brand && !rawName.toLowerCase().includes(brand.toLowerCase())) {
      canonical = `${brand} ${rawName}`
    }

    // Fold explicit grade / origin / cut columns into the canonical so the
    // catalog distinguishes e.g. "US Prime Ribeye" from "AU Grass-fed Ribeye".
    // Additive: only applies when the supplier actually filled those columns,
    // so existing 4-column templates are completely unaffected.
    const qualifiers = [originRaw, gradeRaw].filter(q => q && !canonical.toLowerCase().includes(q.toLowerCase()))
    if (qualifiers.length) canonical = `${qualifiers.join(' ')} ${canonical}`
    if (cutRaw && !canonical.toLowerCase().includes(cutRaw.toLowerCase())) canonical = `${canonical} ${cutRaw}`

    // Append pack_size when meaningful so the catalog disambiguates
    // "Tenderloin 5kg slab" from "Tenderloin 1kg vac pack".
    if (packSize && !canonical.toLowerCase().includes(packSize.toLowerCase())) {
      canonical = `${canonical} (${packSize})`
    }

    // Skip exact duplicates (same canonical+unit+price) — a supplier listing
    // a product twice identically must NOT create a phantom " (2)" row.
    // Same canonical+unit with a DIFFERENT price still gets " (N)" so both
    // genuine price points survive.
    const dedupKey = `${canonical.toLowerCase()}__${unit.toLowerCase()}`
    const priceKey = `${dedupKey}__${price.toFixed(2)}`
    if (seenPriceKey.has(priceKey)) continue
    seenPriceKey.add(priceKey)
    const seenCount = seenKeyCount.get(dedupKey) || 0
    if (seenCount > 0) canonical = `${canonical} (${seenCount + 1})`
    seenKeyCount.set(dedupKey, seenCount + 1)

    // Prefer the supplier's own category label (most reliable), otherwise
    // infer from the canonical name. Always resolves to one of CANON_CATS.
    const category = normalizeCategoryLabel(categoryRaw) || inferCategory(canonical)

    items.push({
      name: rawName,
      canonical,
      price,
      unit,
      stock,
      category,
      supplier_group: supplierGroup,
      supplier_subgroup: supplierSubgroup,
      brand: brand || null,
      producer: brand || notes || null,
      pack_weight: packSize || null,
    })
  }

  console.log('[price-list upload] template-parse: extracted', items.length, 'items from', rows.length - 1, 'data rows')
  return items.length > 0 ? items : null
}

function normalizeSupplierLabel(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 160) || null
}

function supplierPriceWriteError(error) {
  const message = String(error?.message || error || '')
  return /supplier_group|supplier_subgroup/i.test(message)
    ? 'Supplier group columns are not installed. Run migrations/supplier_price_groups.sql before saving this price list.'
    : message
}

// ── 1) price-list (text → AI extract → DB upsert) ─────────────────────────
async function handlePriceList(req, res) {
  // Wall-time tracker so the function can return a partial response BEFORE
  // Vercel's gateway times out (which strips CORS headers and surfaces to
  // the browser as a confusing 504/CORS error). Whichever plan we're on,
  // capping ourselves at 50 s leaves headroom under both Hobby's 10 s
  // (effectively bypassed by skipping the cap then) and Pro's 60 s.
  const REQUEST_STARTED_AT = Date.now()
  const wallElapsed = () => Date.now() - REQUEST_STARTED_AT
  console.log('[upload] handlePriceList: start')

  const auth = await requireAuth(req, res)
  if (!auth) return
  const isAdmin = ['admin', 'super_admin'].includes(auth.profile.role)
  if (!['supplier', 'admin', 'super_admin'].includes(auth.profile.role)) {
    return res.status(403).json({ error: 'Supplier access required' })
  }

  // Cost guard: the file/PDF path can issue many Anthropic calls per request.
  // Cap uploads per user/hour so a runaway client or abuse can't run up the AI
  // bill. Fail-open: if the rate_limits table is unavailable, allow the upload
  // (don't block a legitimate supplier) — the limit still applies normally.
  if (!(await enforce(req, res, { bucket: 'upload-price-list', identifier: auth.user.id || clientIp(req), max: 60, windowSec: 3600, failClosed: false }))) return

  let body
  try { body = await readJsonBody(req) } catch (e) { return res.status(400).json({ error: e.message }) }
  // Accept either pasted text OR a base64-encoded file (PDF / image) for Claude Vision.
  //
  // Two-step preview flow added on top of the legacy single-step flow:
  //   - dry_run: true → parse the file/text and return the extracted items
  //     without touching the DB. The frontend renders them in an editable
  //     preview modal.
  //   - items: [...] → the frontend posts the (possibly edited) items
  //     back here. We skip parsing entirely and feed them straight into
  //     the catalog-match + DB-write pipeline.
  // Old clients keep working unchanged.
  const { text, file_name, file_b64, file_mime, dry_run, replace_all, items: providedItems } = body || {}
  const replaceAll = replace_all === true
  const hasText = typeof text === 'string' && text.trim().length >= 10
  const hasFile = typeof file_b64 === 'string' && file_b64.length > 100 && typeof file_mime === 'string'
  const hasItems = Array.isArray(providedItems) && providedItems.length > 0
  if (!hasText && !hasFile && !hasItems) return res.status(400).json({ error: 'No content provided' })
  // Vercel Hobby plan caps JSON bodies at 4.5 MB. Stay safely under: ~3 MB raw
  // → ~4 MB base64. Bigger PDFs should be split or compressed client-side first.
  if (hasFile && file_b64.length > 4_000_000) {
    return res.status(413).json({ error: 'File too large. Max ~3 MB. Try compressing the PDF or cropping the image.' })
  }

  const collapseExtractedItems = (items) => {
    const byKey = new Map()
    ;(items || []).forEach(item => {
      if (!item?.name || !item?.price || Number(item.price) <= 0) return
      const canonicalName = (item.canonical || item.name || '').trim()
      const unit = (item.unit || 'kg').trim()
      const price = Number(item.price)
      const key = `${canonicalName.toLowerCase()}__${unit.toLowerCase()}__${price.toFixed(2)}`
      const existing = byKey.get(key)
      const normalized = {
        ...item,
        canonical: canonicalName,
        unit,
        price,
        stock: item.stock === '' ? null : item.stock,
      }
      if (!existing) {
        byKey.set(key, normalized)
        return
      }
      byKey.set(key, {
        ...existing,
        ...normalized,
        stock: normalized.stock ?? existing.stock ?? null,
      })
    })
    return Array.from(byKey.values())
  }

  const collapsePriceRows = (rows) => {
    const byKey = new Map()
    ;(rows || []).forEach(row => {
      if (!row?.supplier_id || !row?.product_id) return
      const unit = (row.unit || 'kg').trim()
      const key = `${row.supplier_id}__${row.product_id}__${unit.toLowerCase()}`
      const existing = byKey.get(key)
      if (!existing) {
        byKey.set(key, { ...row, unit })
        return
      }
      byKey.set(key, {
        ...existing,
        ...row,
        unit,
        stock_qty: row.stock_qty ?? existing.stock_qty ?? null,
      })
    })
    return Array.from(byKey.values())
  }

  let supplierId = null, supplierName = 'Supplier'
  const org = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
  supplierId = org?.supplier_id || null
  // Admins may upload on behalf of a supplier by passing supplier_id in the body.
  if (isAdmin && body?.supplier_id) {
    supplierId = String(body.supplier_id)
  }
  // A price-list upload MUST resolve to a supplier. Without this, an admin
  // upload used to create catalog products but write ZERO supplier_prices
  // (the price writes are gated on supplierId) — a silent half-success.
  if (!supplierId) {
    return res.status(403).json({
      error: isAdmin
        ? 'Admin price-list uploads must target a supplier — include supplier_id in the request.'
        : 'No supplier linked to this account'
    })
  }
  let supplierPlan = 'basic'
  if (supplierId) {
    const { data: sup, error: supplierErr } = await supabaseAdmin.from('suppliers').select('name, subscription_plan').eq('id', supplierId).single()
    if (supplierErr) return res.status(500).json({ error: 'Could not verify target supplier' })
    if (!sup) return res.status(404).json({ error: 'Target supplier not found' })
    supplierName = sup.name
    supplierPlan = String(sup?.subscription_plan || 'basic').toLowerCase()
  }

  let uploadId = null
  if (!dry_run) {
    const { data: uploadRecord } = await supabaseAdmin
      .from('price_list_uploads').insert({ supplier_id: supplierId, file_name: file_name || 'price-list', status: 'uploaded' })
      .select('id').single()
    uploadId = uploadRecord?.id || null
  }

  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on server' })

  let extracted = []
  // When true, the catalog match step uses exact canonical_name match only.
  // This prevents the fuzzy matcher from collapsing distinct items in a
  // structured template (e.g. "Sanchoku Tenderloin MS6-7" vs
  // "Sanchoku Tenderloin MS4-5") onto a stale catalog entry from a
  // previous upload, which then get further dedup'd by collapsePriceRows.
  let useStrictMatching = false

  // ── Two-step flow short-circuits ─────────────────────────────────────────
  // 1) Frontend posts items directly (after the user confirmed the preview):
  //    skip parse and feed them into the catalog-match + save pipeline.
  // 2) Frontend posts dry_run + text: parse only, return items, no DB write.
  if (hasItems) {
    extracted = providedItems.map(it => ({
      name: String(it.name || it.canonical || '').trim(),
      canonical: String(it.canonical || it.name || '').trim(),
      price: Number(it.price) || 0,
      unit: String(it.unit || 'kg').trim(),
      stock: it.stock == null || it.stock === '' ? null : Number(it.stock),
      category: it.category || null,
      supplier_group: normalizeSupplierLabel(it.supplier_group),
      supplier_subgroup: normalizeSupplierLabel(it.supplier_subgroup),
      brand: it.brand || null,
      producer: it.producer || it.brand || null,
      pack_weight: it.pack_weight || it.pack_size || null,
      notes: it.notes || null,
    })).filter(it => it.name && it.price > 0)
    useStrictMatching = true
  } else if (dry_run) {
    // Preview must never write to the DB. The structured (text) path returns
    // parsed items below; binary files (PDF/image) have no preview path, so
    // reject instead of falling through to the real save (which used to run).
    if (!hasText) {
      return res.status(400).json({
        error: 'Preview is only available for CSV/Excel uploads — PDF/image files are not previewed (they would save directly).',
        upload_id: uploadId
      })
    }
    const tmplItems = parseCostaraxTemplate(text, supplierName)
    if (!tmplItems || tmplItems.length === 0) {
      if (uploadId) {
        await supabaseAdmin.from('price_list_uploads').update({
          status: 'rejected',
          ai_summary: JSON.stringify({ error: 'Template parse returned no items' })
        }).eq('id', uploadId)
      }
      return res.status(422).json({
        error: 'No products found in the template. Check that the header row matches and rows have product_name + unit + price_php.',
        upload_id: uploadId
      })
    }

    // ── Enrich preview items so the frontend can show price deltas vs the
    // supplier's last upload, market-position badges (cheaper / pricier
    // than the market median), and amber warning highlights for rows that
    // look suspicious (price > 3× market median, unit not in the standard
    // list, big swing vs previous price, etc.).
    //
    // Strategy:
    //   1) Resolve each preview item's canonical+unit to a product_id by
    //      looking it up in the catalog (exact match only — same logic
    //      the save path uses).
    //   2) Pull the supplier's CURRENT supplier_prices for those product
    //      ids → previous_price.
    //   3) Pull OTHER suppliers' active prices for the same product ids
    //      → market_median.
    //   4) Compute flags and attach to each item.
    //
    // All four queries are single round-trips with .in() filters, so the
    // total preview cost stays well under 1 second even at 600 items.
    let enrichedItems = tmplItems
    try {
      const STANDARD_UNITS = new Set([
        'kg','g','lb','oz','pc','pcs','piece','box','case','sack','bag',
        'bottle','can','l','liter','litre','ml','tray','pack','carton',
        'cup','dozen','set','jar','tube','roll'
      ])
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()
      const median = (arr) => {
        if (!arr.length) return null
        const s = [...arr].sort((a, b) => a - b)
        const mid = Math.floor(s.length / 2)
        return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
      }

      // 1) Catalog lookup. Build a key map of canonical+unit -> product_id
      //    by pulling the full active catalog (capped at 5000 — covers any
      //    realistic supplier list including the Hightower 600-row case).
      const { data: catalog } = await supabaseAdmin
        .from('products').select('id, canonical_name, default_unit').eq('active', true).limit(5000)
      const productByKey = new Map()
      ;(catalog || []).forEach(p => {
        const k = `${norm(p.canonical_name)}__${(p.default_unit || '').toLowerCase().trim()}`
        productByKey.set(k, p.id)
      })
      const previewKey = (it) => `${norm(it.canonical || it.name || '')}__${(it.unit || '').toLowerCase().trim()}`
      const matchedIds = new Set()
      const itemToPid = new Map()
      tmplItems.forEach((it, idx) => {
        const k = previewKey(it)
        const pid = productByKey.get(k)
        if (pid) { matchedIds.add(pid); itemToPid.set(idx, pid) }
      })

      // 2) Previous supplier prices
      const prevByPid = {}
      if (supplierId && matchedIds.size > 0) {
        const { data: prev } = await supabaseAdmin
          .from('supplier_prices')
          .select('product_id, price_php, unit')
          .eq('supplier_id', supplierId)
          .in('product_id', [...matchedIds])
        ;(prev || []).forEach(p => {
          prevByPid[`${p.product_id}__${(p.unit || '').toLowerCase().trim()}`] = Number(p.price_php)
        })
      }

      // 3) Market (other suppliers') prices for the same product ids
      const marketByPid = {}
      if (matchedIds.size > 0) {
        const { data: mkt } = await supabaseAdmin
          .from('supplier_prices')
          .select('product_id, price_php, unit, supplier_id')
          .in('product_id', [...matchedIds])
          .eq('active', true)
        ;(mkt || []).forEach(m => {
          if (supplierId && m.supplier_id === supplierId) return
          const k = `${m.product_id}__${(m.unit || '').toLowerCase().trim()}`
          if (!marketByPid[k]) marketByPid[k] = []
          marketByPid[k].push(Number(m.price_php))
        })
      }

      // 4) Build the enriched item
      enrichedItems = tmplItems.map((it, idx) => {
        const pid = itemToPid.get(idx) || null
        const unitKey = (it.unit || '').toLowerCase().trim()
        const prevPrice = pid ? (prevByPid[`${pid}__${unitKey}`] || null) : null
        const marketArr = pid ? (marketByPid[`${pid}__${unitKey}`] || []) : []
        const marketMed = marketArr.length ? median(marketArr) : null
        const price = Number(it.price) || 0

        const flags = []
        if (marketMed && marketMed > 0) {
          const ratio = price / marketMed
          if (ratio > 3) flags.push({ key: 'above_market', label: `Price is ${Math.round(ratio)}× the market median (₱${Math.round(marketMed)})` })
          else if (ratio < 0.33) flags.push({ key: 'below_market', label: `Price is ${Math.round(1 / ratio)}× cheaper than the market median (₱${Math.round(marketMed)}) — typo?` })
        }
        if (prevPrice && prevPrice > 0) {
          const change = (price - prevPrice) / prevPrice
          if (change >= 0.5)  flags.push({ key: 'big_increase', label: `Up ${Math.round(change * 100)}% from your previous price ₱${Math.round(prevPrice)}` })
          if (change <= -0.5) flags.push({ key: 'big_drop',     label: `Down ${Math.round(Math.abs(change) * 100)}% from your previous price ₱${Math.round(prevPrice)}` })
        }
        if (it.unit && !STANDARD_UNITS.has(unitKey)) {
          flags.push({ key: 'unusual_unit', label: `Unit "${it.unit}" is unusual — buyers may not understand it` })
        }
        if (!pid) {
          flags.push({ key: 'new_product', label: 'No matching catalog entry — a new product will be created on save' })
        }

        return {
          ...it,
          previous_price: prevPrice,
          market_median: marketMed,
          market_supplier_count: marketArr.length,
          flags,
          matched_product_id: pid
        }
      })
    } catch (enrichErr) {
      console.warn('[upload preview] enrichment failed (non-fatal):', enrichErr.message)
      // Fall back to plain items if enrichment errors — the preview UI still works.
      enrichedItems = tmplItems
    }

    return res.status(200).json({
      preview: true,
      items: enrichedItems,
      count: enrichedItems.length,
      upload_id: uploadId,
      message: `Parsed ${enrichedItems.length} products. Review and confirm to save.`
    })
  }
  try {
    // Compact 5-field schema: canonical, price, unit, category, stock.
    // The downstream backend (inferStructuredProductMeta) already extracts
    // producer / brand / cut_type / grade_spec / origin_series / form_factor /
    // pack_weight from the canonical name with regex, so asking the AI to
    // emit them is wasted output tokens (~260 vs ~80 per item = 3× the
    // tokens per chunk = 3× the rate-limit cost on Tier 1's 10k tokens/min).
    const ruleBlock = `Extract products from this price list. Return JSON array only.
Each item: {"canonical":"Full English Name No Abbreviations","price":number,"unit":"kg/pc/box/etc","category":"meat|seafood|produce|dairy|dry|beverages|cleaning|packaging","stock":number_or_null}
Rules: skip items without price. For price ranges use lower value. Expand abbreviations (mb2=Marble Grade 2, MS6-7=Marble Score 6-7).
CRITICAL canonical naming:
1. canonical MUST start with the brand/producer if mentioned (look at rightmost column / end of row).
2. canonical MUST include grade/marble score / series from section context (Platinum Label MB9+, F1 Wagyu, Grain Fed).
3. canonical MUST include distinguishing form factor (bone-in/boneless/Frenched/Chump On).
4. canonical MUST include pack/weight band when present.
5. Same cut + different brand/grade MUST get different canonicals. Never collapse.
Examples: "Mayura Platinum Label Tenderloin MB9+" vs "Mayura Signature Series Tenderloin MB8-9+", "Hardwick Australian Lamb Rack Frenched Bone In" vs "Wagstaff Australian Lamb Rack Frenched Bone In".
stock: if source has stock/qty column with number, return it. If "out of stock"/"OOS", return 0. Otherwise null.
Category: meat=beef/lamb/pork/chicken/poultry/cured meats/salami/sausage, seafood=fish/shrimp/squid/crab/scallop, produce=vegetables/fruits/eggs/herbs/mushrooms, dairy=milk/cheese/butter/cream/yogurt/mozzarella/parmesan, dry=rice/flour/oil/canned/spices/pasta/sauce/coffee/sugar, beverages=drinks/juice/water/soda/wine/beer, cleaning=detergents/sanitizers/janitorial/disposable napkins, packaging=boxes/bags/containers/cups/cutlery. Put cheese and any milk-based product in dairy, NOT dry.
Supplier: ${supplierName}`

    // maxRetries: 0 disables the SDK's internal exponential-backoff retry on
    // 429 / 5xx. We handle retries ourselves with bounded concurrency so we
    // know exactly how long a chunk can take. With the default (2 internal
    // retries × up to 60 s backoff each), a single rate-limited chunk could
    // silently block for ~2 minutes inside the SDK and cause a 504 even
    // though our outer code looks fine.
    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 })
    let userContent
    // Always use Haiku — it's fast enough to finish within Vercel Hobby's 10-second
    // function limit. PDFs are pre-processed into text server-side with pdf-parse
    // so we never need to send a raw PDF binary to the AI (which would require
    // Sonnet and would always timeout at 10s).
    const model = 'claude-haiku-4-5-20251001'

    if (hasFile) {
      const isPdf   = /pdf/i.test(file_mime)
      const isImage = /^image\//i.test(file_mime)
      if (!isPdf && !isImage) {
        return res.status(415).json({ error: `Unsupported file type "${file_mime}". Use PDF or image (jpg, png, webp).` })
      }

      console.log(`[upload] t=${wallElapsed()}ms file received: ${isPdf?'PDF':'image'}, ${file_b64.length} bytes b64`)
      if (isPdf) {
        // Extract text from the PDF with pdf-parse (runs in <1 s server-side).
        // This avoids the 10-second Vercel Hobby timeout that Sonnet + raw PDF
        // would cause. For scanned/image-only PDFs pdf-parse returns little text;
        // in that case we fall back to a polite error asking the user to use an
        // image screenshot instead.
        const pdfBuffer = Buffer.from(file_b64, 'base64')
        let pdfText = ''
        try {
          const parsed = await pdfParse(pdfBuffer, { max: 0 })
          pdfText = (parsed.text || '').trim()
        } catch (pdfErr) {
          console.warn('[price-list upload] pdf-parse failed:', pdfErr.message)
        }
        if (pdfText.length < 80) {
          return res.status(422).json({
            error: 'Could not extract text from this PDF. It may be a scanned image. Please take a screenshot and upload as a JPG/PNG instead.'
          })
        }
        // ── Pre-process: extract only lines containing a price ──────────────
        // Raw pdf-parse output is ~60% noise: page headers, column headers,
        // section titles, blank lines. Each 6000-char raw chunk contains only
        // 56–90 product lines mixed with equal noise, and Haiku wastes its
        // max_tokens budget on that noise, yielding just 9–11 products per call.
        // By pre-filtering to price-bearing lines only, each chunk becomes
        // densely packed with products → 70 products per chunk, ~9 chunks total.
        //
        // The price-line regex is intentionally lax: handles ASCII "/kg" as
        // well as fullwidth "／ｋｇ" (Japanese price lists) and tolerates a
        // space between the decimal and the slash ("5,500.00 / kg").
        const PRICE_LINE_RX = /\d[\d,]*\.\d{2}\s*[\/／]\s*\S/
        // Aggressive page-header filter: catches phone, email, addresses, page
        // numbers, street tokens that recur on every page of structured PDFs.
        const PAGE_HDR_RX = /\+63|@|^phone:?$|^fax:?$|^email:?$|Parañaque|Metro Manila|^1700\s|Philippines|^Page\b|San Victores|Seacom|San Antonio|^\d{1,3}$/i
        const COL_HDR_RX  = /^Product Description[\s\t]+(Specs|Marble|Grade|Origin|Brand)/i
        const SECTION_RX  = /^[A-Z][A-Z\s\-\/&"]+[A-Z]\s*$/  // ALL-CAPS section headers
        const PRODUCT_SHAPE_RX = /(?:\d+(?:\.\d+)?\s*(?:kg|g|lb|oz)\s*\/\s*(?:slab|pc|pack|bone|case|box|tray)|\b(?:bone in|boneless|tenderloin|strip loin|rib eye|cube roll|short loin|sirloin|tomahawk|rack loin|loin ribs|chuck roll)\b)/i
        // A "subgroup" line is something like "Platinum Label MB9+",
        // "Signature Series MB8-9+", "F1 Wagyu", "Angus", "Grain Fed",
        // "Australian Lamb", "Australian Beef", "Full Blood Wagyu" — the
        // sub-header that describes the grade/origin/brand of the rows
        // that follow it. They usually contain capitalised words and are
        // short (< 60 chars). We require at least one capitalised word
        // so we don't accidentally pick up stray fragments.
        const looksLikeSubgroup = (line) => {
          if (line.length < 3 || line.length >= 60) return false
          if (PRODUCT_SHAPE_RX.test(line)) return false
          if (PAGE_HDR_RX.test(line)) return false
          // At least one capitalised word
          if (!/[A-Z][a-zA-Z+]+/.test(line)) return false
          return true
        }
        const rawLines = pdfText.split('\n').map(l => l.trim())
        let curSection = '', curSubgroup = ''
        const productLines = []
        for (let li = 0; li < rawLines.length; li++) {
          const line = rawLines[li]
          if (!line || PAGE_HDR_RX.test(line) || COL_HDR_RX.test(line)) continue
          if (SECTION_RX.test(line) && line.length < 70) { curSection = line; curSubgroup = ''; continue }
          if (PRICE_LINE_RX.test(line)) {
            // If the price-line is short (price-only, no product name),
            // back-track to the previous price line and pull the full
            // product block as context. No fixed line limit — column-based
            // PDFs (e.g. Japanese price lists) can spread one product over
            // 20+ lines.
            let combinedLine = line
            if (line.length < 40) {
              const ctx = []
              for (let j = li - 1; j >= 0; j--) {
                const prev = rawLines[j]
                if (!prev) continue
                if (PRICE_LINE_RX.test(prev)) break
                if (PAGE_HDR_RX.test(prev) || COL_HDR_RX.test(prev)) continue
                ctx.unshift(prev)
                if (ctx.length >= 50) break
              }
              if (ctx.length) {
                let joined = ctx.join(' | ')
                if (joined.length > 700) joined = joined.slice(-700)
                combinedLine = `${joined} | ${line}`
              }
            }
            // Prefix with section + sub-group context so AI can form proper canonical names
            const prefix = [curSection, curSubgroup].filter(Boolean).join(' > ')
            productLines.push(prefix ? `${prefix} | ${combinedLine}` : combinedLine)
            // ⚠️ DO NOT reset curSubgroup here. The sub-header (e.g. "Platinum
            // Label MB9+") applies to EVERY product underneath it until a new
            // section/subgroup appears. Resetting after each product caused
            // the 2nd, 3rd... product under each grade to lose its grade
            // context, which made the AI produce duplicate canonicals and
            // triggered fake "(2)" auto-renames.
          } else if (looksLikeSubgroup(line)) {
            curSubgroup = line  // grade/breed/origin sub-header
          }
        }
        console.log(`[upload] t=${wallElapsed()}ms pre-extracted ${productLines.length} product lines (PDF was ${pdfText.length} chars)`)

        // ── Diagnostics container ───────────────────────────────────────────
        const dx = {
          pdf_text_chars: pdfText.length,
          pdf_raw_lines: rawLines.length,
          product_lines_after_prefilter: productLines.length,
          chunks_total: 0,
          chunks_succeeded: 0,
          chunks_succeeded_on_first_try: 0,
          chunks_succeeded_on_retry: 0,
          chunks_failed: 0,
          chunks_truncated: 0,
          retries_attempted: 0,
          failed_chunk_ids: [],
          truncated_chunk_ids: [],
          chunk_input_lines_total: 0,
          chunk_items_emitted_total: 0,
          ai_items_raw: 0,
          after_canonical_dedup: 0,
          after_autorename: 0,
        }

        // Smaller chunks = faster per-call AI completion = lower wall time.
        // 25 lines × ~175 tok/item ≈ 4400 output tokens per chunk (~5 s on
        // Haiku 4.5). 25 chunks × 25 lines = 625-line capacity (enough for
        // most price lists).
        const LINES_PER_CHUNK = 25
        const MAX_CHUNKS = 25

        if (productLines.length > 0) {
          const chunks = []
          for (let i = 0; i < productLines.length && chunks.length < MAX_CHUNKS; i += LINES_PER_CHUNK) {
            chunks.push(productLines.slice(i, i + LINES_PER_CHUNK).join('\n'))
          }
          dx.chunks_total = chunks.length
          // maxRetries: 0 — handle retry logic in our own bounded pool. The
          // SDK's default internal retry on 429 would otherwise silently stall
          // a chunk for up to ~2 minutes and trigger Vercel's 504 timeout.
          const anthropicInner = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 })
          // Simplified prompt for clean pre-processed input:
          // each line is already "SECTION > Sub-group | Name Specs Brand Price/unit"
          const chunkRule = `${ruleBlock}
Format: each line is one product. Lines may be prefixed with "SECTION > Sub-group | " context.
Use the context to build a complete canonical name (e.g. "CHILLED BEEF > F1 Wagyu | Tenderloin MS6-7 … Sanchoku" → canonical "Sanchoku F1 Wagyu Tenderloin Marble Score 6-7").
IMPORTANT: Every input line MUST become one item in the output JSON array. Do not skip lines. If you can't parse a line, still emit it with whatever fields you can extract.`

          // Worker-pool concurrency cap.
          //
          // On Vercel Pro the function has 60 s, so we no longer have to be
          // clever about wall time. The simplest reliable strategy: cap how
          // many chunks are in flight at any moment so we never exceed
          // Anthropic's observed ~9-concurrent-connection ceiling on this
          // tier. 7 in flight gives a 2-slot safety margin.
          //
          // Math: 16 chunks ÷ 7 workers ≈ 2.3 chunks each × ~3-5 s per chunk
          // ≈ 8-12 s wall. Comfortably below 60 s.
          //
          // This replaces the two-phase strategy (b5a55f8) which kept
          // returning network errors even on Pro — likely due to a subtle
          // bug in the merge / diagnostics roll-up. Worker pool is simpler
          // and easier to reason about.
          // Concurrency 3 = at most ~6k output tokens in flight at any
          // moment (3 chunks × ~2k each with the compact 5-field schema),
          // safely under Tier 1's 10k tokens/minute Anthropic rate limit.
          // This is the real bottleneck — not concurrent-connections, but
          // output-tokens-per-minute. Concurrency 6 would emit ~12k/min
          // and trigger 429s on chunks 7+.
          const CHUNK_CONCURRENCY = 3
          console.log(`[upload] Pipeline: ${chunks.length} chunks, concurrency=${CHUNK_CONCURRENCY}`)

          const callChunkOnce = async (chunk) => anthropicInner.messages.create({
            model,
            // 25 items × ~80 tokens with the compact 5-field schema = ~2k
            // tokens; 3k gives comfortable headroom for slightly larger
            // canonical names without truncation.
            max_tokens: 3000,
            temperature: 0,
            system: 'You are a JSON extraction API. Output ONLY a valid JSON array. No markdown, no explanation, no text outside the JSON array. Every input line MUST produce one array element.',
            messages: [{ role: 'user', content: `${chunkRule}\n---\n${chunk}\n---\nJSON:` }]
          })
          const isRateLimit = (e) => e && (e.status === 429 || /rate.?limit|too many requests|concurrent connections/i.test(e.message || ''))

          const callChunk = async (chunk, idx) => {
            const lineCount = chunk.split('\n').length
            dx.chunk_input_lines_total += lineCount

            // Custom retry: short backoff (300-800 ms) on 429, ONE retry max.
            // SDK's internal retry is disabled (maxRetries: 0) because its
            // exponential backoff up to ~60 s could stall the whole function.
            // With our concurrency cap of 6 < 9, 429s should be rare.
            let r = null
            let lastErr = null
            try { r = await callChunkOnce(chunk) }
            catch (e) { lastErr = e }
            const usedRetry = !r && isRateLimit(lastErr)
            if (usedRetry) {
              dx.retries_attempted += 1
              const delay = 300 + Math.floor(Math.random() * 500)
              console.warn(`[chunk ${idx}] RATE_LIMITED — retrying in ${delay}ms`)
              await new Promise(res => setTimeout(res, delay))
              try { r = await callChunkOnce(chunk); lastErr = null }
              catch (e) { lastErr = e }
            }

            if (!r) {
              const tag = lastErr?.status === 429 ? 'RATE_LIMITED' : (lastErr?.status ? `HTTP_${lastErr.status}` : 'ERROR')
              console.error(`[chunk ${idx}] ${tag}: ${(lastErr?.message || '').slice(0, 200)}`)
              dx.chunks_failed += 1
              dx.failed_chunk_ids.push({ idx, error: lastErr?.message || 'unknown', status: lastErr?.status || null })
              return { idx, text: '', lines_in: lineCount }
            }
            const text = r.content?.[0]?.text?.trim() || ''
            const truncated = r.stop_reason === 'max_tokens'
            console.log(`[chunk ${idx}] in=${r.usage?.input_tokens} out=${r.usage?.output_tokens} len=${text.length} stop=${r.stop_reason} lines_in=${lineCount} retry=${usedRetry}`)
            dx.chunks_succeeded += 1
            if (usedRetry) dx.chunks_succeeded_on_retry += 1
            else dx.chunks_succeeded_on_first_try += 1
            if (truncated) {
              dx.chunks_truncated += 1
              dx.truncated_chunk_ids.push(idx)
            }
            return { idx, text, lines_in: lineCount }
          }

          // Worker-pool runner: N workers each pull the next unassigned
          // chunk from a shared cursor. Never more than N in flight.
          const runPool = async (items, concurrency, fn) => {
            const out = new Array(items.length)
            let cursor = 0
            const worker = async () => {
              while (true) {
                const i = cursor++
                if (i >= items.length) return
                out[i] = await fn(items[i], i)
              }
            }
            await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
            return out
          }
          console.log(`[upload] t=${wallElapsed()}ms starting AI pool of ${chunks.length} chunks`)
          const downstreamResults = await runPool(chunks, CHUNK_CONCURRENCY, callChunk)
          console.log(`[upload] t=${wallElapsed()}ms AI pool done: ${dx.chunks_succeeded} ok, ${dx.chunks_failed} failed`)
          dx.t_ai_done_ms = wallElapsed()

          // Merge all chunk results — count items emitted per chunk so we know
          // which chunks under-produced (truncation, partial JSON parse, etc).
          const allItems = []
          for (const { idx, text } of downstreamResults) {
            if (!text) continue
            const m = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/) || text.match(/(\[[\s\S]*)/)
            let raw = m ? (m[1] || m[0]).trim() : text.trim()
            if (!raw.startsWith('[')) raw = '[' + raw
            if (!raw.trimEnd().endsWith(']')) {
              const last = raw.lastIndexOf('},')
              raw = (last > 0 ? raw.slice(0, last + 1) : raw) + ']'
            }
            try {
              const items = JSON.parse(raw)
              dx.chunk_items_emitted_total += items.length
              allItems.push(...items)
            } catch (_) {
              console.warn(`[price-list chunk ${idx}] JSON parse failed, items lost`)
            }
          }
          dx.ai_items_raw = allItems.length
          console.log('[price-list upload] total items before dedup:', allItems.length, 'diagnostics so far:', JSON.stringify(dx))
          // Deduplicate by CANONICAL name + unit + price (not name).
          // Many products share the same base cut name ("Tenderloin", "Chuck Roll")
          // but are distinct entries because they differ in brand/grade/origin.
          // Using the canonical (which includes brand/grade) preserves all unique products
          // while still removing genuine duplicates from chunk-boundary overlap.
          const seen = new Set()
          let filtered = allItems.filter(i => {
            if (!i?.name) return false
            const canonicalName = (i.canonical || i.name || '').toLowerCase().trim()
            const unit = (i.unit || 'kg').toLowerCase().trim()
            const price = Number(i.price || 0)
            const key = `${canonicalName}__${unit}__${price.toFixed(2)}`
            if (seen.has(key)) return false
            seen.add(key)
            return price > 0
          })
          dx.after_canonical_dedup = filtered.length
          // Auto-rename duplicates that share canonical+unit with different prices:
          // append " (2)", " (3)", … so each gets a distinct product row.
          // Without this, collapsePriceRows would drop all but one price.
          let renameCount = 0
          const seenKeyCountPdf = new Map()
          extracted = filtered.map(i => {
            const c = (i.canonical || i.name || '').trim()
            const u = (i.unit || 'kg').trim()
            const k = `${c.toLowerCase()}__${u.toLowerCase()}`
            const n = seenKeyCountPdf.get(k) || 0
            seenKeyCountPdf.set(k, n + 1)
            if (n > 0) { renameCount += 1; return { ...i, canonical: `${c} (${n + 1})` } }
            return i
          })
          dx.after_autorename = extracted.length
          dx.autorenamed_count = renameCount
          console.log('[price-list upload] extracted after dedup+filter:', extracted.length, 'renamed:', renameCount)
          // If everything came back empty, return 500 WITH the diagnostics so
          // we can see exactly why (all chunks failed? JSON parse? truncated?)
          // instead of just throwing an opaque error.
          if (!extracted.length) {
            console.error('[upload] All chunks empty after pipeline:', JSON.stringify(dx))
            if (uploadId) {
              await supabaseAdmin.from('price_list_uploads').update({
                status: 'rejected',
                ai_summary: JSON.stringify({ error: 'No items extracted', diagnostics: dx })
              }).eq('id', uploadId).catch(() => {})
            }
            return res.status(500).json({
              error: 'No products could be extracted from the PDF. All AI chunks returned empty.',
              detail: `${dx.chunks_failed} chunks failed (of ${dx.chunks_total}). Check diagnostics for per-chunk error.`,
              diagnostics: dx
            })
          }
          // Jump straight to DB upsert — bypass the single-call code.
          // Strict (canonical_name, default_unit) match against the catalog —
          // mirrors the XLSX template path. The previous fuzzy matcher
          // collapsed multiple AI-generated canonicals onto the same stale
          // catalog product_id; collapsePriceRows then dropped the
          // duplicates (we lost ~150 of 581 items on the Hightower PDF).
          // With strict match each distinct (canonical, unit) gets its own
          // product row, exact re-uploads find the existing row, and
          // similar-but-different items create new products instead of
          // collapsing.
          const _mkOn2 = await productMatchKeySupported()
          const catalog2 = await supabaseAdmin.from('products').select(_mkOn2 ? 'id, canonical_name, default_unit, match_key' : 'id, canonical_name, default_unit').eq('active', true)
          const products2 = catalog2.data || []
          function normalize2(s) { return (s||'').toLowerCase().replace(/[^a-z0-9\s]/g,' ').replace(/\s+/g,' ').trim() }
          // Dual index: match_key (primary, aligned with the upsert's onConflict
          // so we reuse ids instead of overwriting another supplier's row) +
          // normalized canonical_name (fallback for not-yet-backfilled rows).
          const productsByExactKey2 = new Map()
          const productsByMatchKey2 = new Map()
          for (const p of products2) {
            const u = (p.default_unit||'').toLowerCase().trim()
            productsByExactKey2.set(`${normalize2(p.canonical_name)}__${u}`, p)
            if (_mkOn2 && p.match_key) productsByMatchKey2.set(`${p.match_key}__${u}`, p)
          }
          function matchProductStrict2(canonical, unit) {
            const u = (unit||'').toLowerCase().trim()
            if (_mkOn2) {
              const byMk = productsByMatchKey2.get(`${matchKey(canonical)}__${u}`)
              if (byMk) return byMk
            }
            return productsByExactKey2.get(`${normalize2(canonical)}__${u}`) || null
          }
          const validItems2 = collapseExtractedItems(extracted)
          dx.after_collapse_extracted = validItems2.length
          dx.catalog_size = products2.length
          const toCreate2 = [], priceRows2 = []
          const parseStock2 = (v) => { if (v===null||v===undefined||v==='') return null; const n=Number(v); return Number.isFinite(n)&&n>=0?n:null }
          // Track how many distinct items hit the SAME existing product_id —
          // if two AI-distinct canonicals collapse to one catalog row, the
          // second one's price will be lost by collapsePriceRows later.
          const matchedProductIdCounts = new Map()
          for (const item of validItems2) {
            const canonicalName = (item.canonical||item.name).trim()
            const category_id = CANON_CATS.includes(item.category) ? item.category : (normalizeCategoryLabel(item.category) || inferCategory(canonicalName))
            const unit = (item.unit||'kg').trim()
            const product = matchProductStrict2(canonicalName, unit)
            const stock_qty = parseStock2(item.stock)
            if (product) {
              matchedProductIdCounts.set(product.id, (matchedProductIdCounts.get(product.id) || 0) + 1)
              priceRows2.push({ supplier_id: supplierId, product_id: product.id, price_php: parseFloat(item.price), stock_qty, unit, supplier_group: normalizeSupplierLabel(item.supplier_group), supplier_subgroup: normalizeSupplierLabel(item.supplier_subgroup), active: true, updated_at: new Date().toISOString() })
            } else {
              const meta = inferStructuredProductMeta(canonicalName, unit, item)
              toCreate2.push({
                canonical_name: canonicalName,
                match_key: matchKey(canonicalName),
                category_id,
                default_unit: unit,
                active: true,
                ...meta,
                _price: parseFloat(item.price),
                _unit: unit,
                _stock: stock_qty,
                _supplier_group: normalizeSupplierLabel(item.supplier_group),
                _supplier_subgroup: normalizeSupplierLabel(item.supplier_subgroup)
              })
            }
          }
          dx.matched_existing_items = priceRows2.length
          dx.to_create_items = toCreate2.length
          // How many existing-product collisions? (≥2 AI items → same catalog id)
          const collisionPairs = [...matchedProductIdCounts.values()].filter(n => n > 1)
          dx.match_collisions = collisionPairs.length
          dx.items_lost_to_match_collisions = collisionPairs.reduce((a, n) => a + (n - 1), 0)
          // ── Basic plan 100-product cap (airtight on the PDF path too) ──
          // The main/structured save path enforces this; without the same guard
          // here a Basic supplier could bypass the cap with a large PDF upload.
          // Pro/Corporate are uncapped (supplierPlan gate below).
          if (!isAdmin && supplierId && supplierPlan === 'basic') {
            const matchedIds2 = new Set(priceRows2.map(r => r.product_id).filter(Boolean))
            const toCreateKeys2 = new Set(toCreate2.map(i => `${String(i.canonical_name || '').toLowerCase().trim()}__${String(i.default_unit || 'kg').toLowerCase().trim()}`))
            const existingPr2 = await fetchAllActiveSupplierPriceRows(supplierId)
            const existingIds2 = new Set((existingPr2 || []).map(r => r.product_id).filter(Boolean))
            const projectedDistinct2 = replaceAll
              ? (matchedIds2.size + toCreateKeys2.size)
              : (new Set([...existingIds2, ...matchedIds2]).size + toCreateKeys2.size)
            if (projectedDistinct2 > 100) {
              if (uploadId) await supabaseAdmin.from('price_list_uploads')
                .update({ status: 'rejected', ai_summary: JSON.stringify({ error: 'Basic plan 100-product cap', projected: projectedDistinct2 }) })
                .eq('id', uploadId).catch(() => {})
              return res.status(403).json({
                error: `Basic plan is limited to 100 products. This upload would leave your catalog with ${projectedDistinct2} indexed products.`,
                code: 'PLAN_PRODUCT_CAP',
                plan: 'basic',
                limit: 100,
                current: existingIds2.size,
                projected: projectedDistinct2,
                mode: replaceAll ? 'replace' : 'merge'
              })
            }
          }
          if (toCreate2.length) {
            const schemaSupportsMeta = await productMetadataSchemaSupported()
            const _mkOn = await productMatchKeySupported()
            // Deduplicate by (canonical_name, default_unit) — same product can appear
            // multiple times with different prices; unique constraint forbids duplicate rows.
            const uniq2Map = new Map()
            for (const item of toCreate2) {
              const k = productKey(item.canonical_name, item.default_unit, _mkOn)
              if (!uniq2Map.has(k)) uniq2Map.set(k, item)
            }
            const uniqueToCreate2 = Array.from(uniq2Map.values())
            dx.to_create_after_dedup = uniqueToCreate2.length
            dx.to_create_dropped_by_dedup = toCreate2.length - uniqueToCreate2.length
            const insertPayload = uniqueToCreate2.map(({_price,_unit,_stock,_supplier_group,_supplier_subgroup, ...p}) => {
              if (!_mkOn) delete p.match_key
              if (schemaSupportsMeta) return p
              const { producer, brand, cut_type, grade_spec, origin_series, form_factor, pack_weight, ...legacy } = p
              return legacy
            })
            const { data: newP, error: upsertErr } = await supabaseAdmin.from('products')
              .upsert(insertPayload, { onConflict: _mkOn ? 'match_key,default_unit' : 'canonical_name,default_unit', ignoreDuplicates: false })
              .select(_mkOn ? 'id,canonical_name,default_unit,match_key' : 'id,canonical_name,default_unit')
            if (upsertErr) {
              console.error('[price-list upload] products upsert FAILED:', upsertErr.message)
              dx.products_upsert_error = upsertErr.message
            }
            dx.products_upserted = newP?.length || 0
            if (newP) {
              const idLookup2 = new Map()
              newP.forEach(p => { idLookup2.set(productKey(p.canonical_name, p.default_unit, _mkOn), p.id) })
              let priceRowsBefore = priceRows2.length
              toCreate2.forEach(item => {
                const k = productKey(item.canonical_name, item.default_unit, _mkOn)
                const pid = idLookup2.get(k)
                if (pid) priceRows2.push({ supplier_id: supplierId, product_id: pid, price_php: item._price, stock_qty: item._stock, unit: item._unit, supplier_group: item._supplier_group, supplier_subgroup: item._supplier_subgroup, active: true, updated_at: new Date().toISOString() })
              })
              dx.price_rows_added_from_new_products = priceRows2.length - priceRowsBefore
            }
          }
          let persistErr = null
          dx.price_rows_before_collapse = priceRows2.length
          const dedupedPriceRows2 = collapsePriceRows(priceRows2)
          dx.price_rows_after_collapse = dedupedPriceRows2.length
          dx.price_rows_lost_in_collapse = priceRows2.length - dedupedPriceRows2.length
          if (dedupedPriceRows2.length && supplierId) {
            // Merge semantics: replace only the prices for products present in
            // THIS upload, leaving the supplier's other products (from earlier
            // uploads) intact. Deleting just the incoming product_ids replaces a
            // re-uploaded product's price cleanly — no duplicate-on-retry, which
            // is what the old full-wipe was guarding against — without silently
            // removing products a buyer could otherwise still find in search.
            const incomingIds2 = [...new Set(dedupedPriceRows2.map(r => r.product_id))]
            // Back up the rows we are about to delete so a failed insert can be
            // rolled back — there is no DB transaction across PostgREST calls, so
            // a delete-then-failed-insert used to wipe the supplier's prices.
            // replace_all wipes the WHOLE supplier catalog (was wrongly merging);
            // merge replaces only the incoming product_ids.
            let _bq2 = supabaseAdmin.from('supplier_prices').select('*').eq('supplier_id', supplierId)
            if (!replaceAll) _bq2 = _bq2.in('product_id', incomingIds2)
            const { data: _backup2 } = await _bq2
            let _del2 = supabaseAdmin.from('supplier_prices').delete().eq('supplier_id', supplierId)
            if (!replaceAll) _del2 = _del2.in('product_id', incomingIds2)
            const { error: deleteErr } = await _del2
            dx.merge_delete_error = deleteErr?.message || null
            if (deleteErr) {
              persistErr = 'Could not clear existing supplier prices: ' + deleteErr.message
            } else {
              const { error: insertErr2 } = await supabaseAdmin
                .from('supplier_prices')
                .insert(dedupedPriceRows2)
              if (insertErr2) {
                persistErr = 'Could not save supplier prices: ' + supplierPriceWriteError(insertErr2)
                // Restore the deleted rows so the supplier doesn't lose prices.
                if (_backup2 && _backup2.length) await supabaseAdmin.from('supplier_prices').insert(_backup2)
              } else {
                // Seed comparison_key on this supplier's still-ungrouped
                // products so new items compare across suppliers immediately.
                try { await fillMissingComparisonKeys(supabaseAdmin, incomingIds2) }
                catch (e) { console.warn('[upload v2] comparison-key fill failed (non-fatal):', e.message) }
                if (replaceAll) {
                  // A full replace dropped this supplier's previously-listed
                  // products that aren't in the new file — prune any that no
                  // other supplier still sells, so a re-upload leaves no orphan
                  // catalog rows behind (inflated counts / stale search / groups).
                  try {
                    const _oldIds2 = [...new Set((_backup2 || []).map(r => r.product_id).filter(Boolean))]
                    const _dropped2 = _oldIds2.filter(id => !incomingIds2.includes(id))
                    if (_dropped2.length) {
                      const _pr = await pruneUnreferencedProducts(supabaseAdmin, _dropped2)
                      dx.orphans_pruned = _pr?.deleted || 0
                    }
                  } catch (e) { console.warn('[upload v2] orphan prune failed (non-fatal):', e.message) }
                }
              }
            }
          }
          const matched2 = dedupedPriceRows2.length
          dx.price_rows_saved = matched2
          dx.t_total_ms = wallElapsed()
          // Final summary: total drop from PDF input to saved rows. The user
          // sees this number directly in the response and can pinpoint which
          // step caused the loss.
          dx.total_dropped_from_input = dx.product_lines_after_prefilter - matched2
          console.log(`[upload] t=${wallElapsed()}ms FINAL DIAGNOSTICS:`, JSON.stringify(dx))
          if (persistErr) {
            if (uploadId) {
              await supabaseAdmin.from('price_list_uploads').update({
                status: 'rejected',
                ai_summary: JSON.stringify({ extracted: extracted.length, matched: matched2, created: toCreate2.length, error: persistErr, diagnostics: dx })
              }).eq('id', uploadId)
            }
            return res.status(500).json({ error: persistErr, extracted: extracted.length, matched: matched2, created: toCreate2.length, diagnostics: dx })
          }
          if (uploadId) await supabaseAdmin.from('price_list_uploads').update({ status: 'needs_review', ai_summary: JSON.stringify({ extracted: extracted.length, matched: matched2, created: toCreate2.length, diagnostics: dx }) }).eq('id', uploadId)
          return res.status(201).json({ message: `Done! ${matched2} product${matched2!==1?'s':''} indexed (${toCreate2.length} new added to catalog).`, extracted: extracted.length, matched: matched2, created: toCreate2.length, anomalies: [], diagnostics: dx })
        }
        // Fallback: PDF had no recognisable price lines (unusual format).
        // Send first 6000 chars of raw text as a best-effort single call.
        userContent = `${ruleBlock}\n---\n${pdfText.slice(0, 6000)}\n---\nJSON:`
      } else {
        // Images: send as vision block (Haiku supports image vision natively)
        userContent = [
          { type: 'image', source: { type: 'base64', media_type: file_mime, data: file_b64 } },
          { type: 'text', text: `${ruleBlock}\n\nThe price list is the attached image. Read every product line and emit the JSON array. Output ONLY JSON.` }
        ]
      }
    } else if (!extracted.length) {
      // ── Text path (CSV / TSV / XLSX-converted) ─────────────────────────
      // Guard with `!extracted.length`: the two-step commit flow POSTs
      // { items } (no `text`/`file`), so `extracted` is already populated
      // from providedItems above. Without this guard we'd fall in here,
      // call parseCostaraxTemplate(undefined) → null → the AI chunker, and
      // crash on `text.length` ("Cannot read properties of undefined
      // (reading 'length')"). When items are pre-supplied, skip extraction
      // entirely and fall straight through to the catalog-match + save.
      // 1. Try direct template parse (no AI needed, handles all rows).
      const tmplItems = parseCostaraxTemplate(text, supplierName)
      if (tmplItems && tmplItems.length > 0) {
        extracted = tmplItems
        useStrictMatching = true  // template canonicals are deterministic — don't fuzzy match
        // Fall through to catalog lookup below — skip the AI call.
      } else {
        // 2. For long text → chunked parallel AI calls.
        // 3. For short text → single AI call (original behaviour).
        //
        // Chunk by character count, not lines: browser pdfjs returns one
        // very long line per page (~1KB each), so a 20-page PDF has only
        // ~20 lines — the old "lines.length > 60" gate skipped chunking
        // and the AI then truncated its output past 4000 tokens.
        const CHARS_PER_CHUNK = 3500   // ~875 tokens input → ~875 tokens output room left
        const MAX_CHUNKS = 10
        const NEEDS_CHUNKING = text.length > 6000
        if (NEEDS_CHUNKING) {
          // Greedy chunk on line boundaries; fall back to hard-cut if any
          // single line is itself larger than the chunk size.
          const lines = text.split('\n').filter(l => l.trim().length > 0)
          const textChunks = []
          let cur = ''
          for (const ln of lines) {
            if (ln.length > CHARS_PER_CHUNK) {
              // Single line too big — hard-cut it
              if (cur) { textChunks.push(cur); cur = '' }
              for (let off = 0; off < ln.length && textChunks.length < MAX_CHUNKS; off += CHARS_PER_CHUNK) {
                textChunks.push(ln.slice(off, off + CHARS_PER_CHUNK))
              }
              continue
            }
            if (cur.length + ln.length + 1 > CHARS_PER_CHUNK) {
              textChunks.push(cur)
              if (textChunks.length >= MAX_CHUNKS) { cur = ''; break }
              cur = ln
            } else {
              cur = cur ? `${cur}\n${ln}` : ln
            }
          }
          if (cur && textChunks.length < MAX_CHUNKS) textChunks.push(cur)

          console.log(`[price-list upload] text chunking: ${textChunks.length} chunks (~${text.length} chars total)`)
          const anthropicInner2 = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 })
          const chunkResults2 = await Promise.all(textChunks.map((chunk, idx) =>
            anthropicInner2.messages.create({
              model, max_tokens: 3000, temperature: 0,
              system: 'You are a JSON extraction API. Output ONLY a valid JSON array. No markdown, no explanation, no text outside the JSON array.',
              messages: [{ role: 'user', content: `${ruleBlock}\n---\n${chunk}\n---\nJSON:` }]
            }).then(r => {
              const t = r.content?.[0]?.text?.trim() || ''
              console.log(`[text-chunk ${idx}] in=${r.usage?.input_tokens} out=${r.usage?.output_tokens} len=${t.length}`)
              return t
            }).catch(e => { console.error(`[text-chunk ${idx}] FAILED:`, e.message); return '' })
          ))
          const allTextItems = []
          for (const chunkContent of chunkResults2) {
            if (!chunkContent) continue
            const m = chunkContent.match(/```(?:json)?\s*([\s\S]*?)\s*```/) || chunkContent.match(/(\[[\s\S]*)/)
            let raw = m ? (m[1] || m[0]).trim() : chunkContent.trim()
            if (!raw.startsWith('[')) raw = '[' + raw
            if (!raw.trimEnd().endsWith(']')) {
              const last = raw.lastIndexOf('},')
              raw = (last > 0 ? raw.slice(0, last + 1) : raw) + ']'
            }
            try { const items = JSON.parse(raw); allTextItems.push(...items) } catch (_) {}
          }
          // Dedup by canonical+unit+price; auto-rename same canonical+unit
          // with different prices so collapsePriceRows doesn't drop variants.
          const seenText = new Set()
          let filteredText = allTextItems.filter(i => {
            if (!i?.name) return false
            const key = `${(i.canonical||i.name).toLowerCase()}__${(i.unit||'kg').toLowerCase()}__${Number(i.price||0).toFixed(2)}`
            if (seenText.has(key)) return false
            seenText.add(key)
            return Number(i.price) > 0
          })
          const seenKeyCountTxt = new Map()
          extracted = filteredText.map(i => {
            const c = (i.canonical || i.name || '').trim()
            const u = (i.unit || 'kg').trim()
            const k = `${c.toLowerCase()}__${u.toLowerCase()}`
            const n = seenKeyCountTxt.get(k) || 0
            seenKeyCountTxt.set(k, n + 1)
            if (n > 0) return { ...i, canonical: `${c} (${n + 1})` }
            return i
          })
          console.log('[price-list upload] text-chunk extracted:', extracted.length, 'items')
        } else {
          // Short text — single AI call
          userContent = `${ruleBlock}\n---\n${text}\n---\nJSON:`
        }
      }
    }

    // ── Single AI call (images, PDF fallback, short text) ────────────────
    if (!extracted.length && userContent !== undefined) {
    const aiMsg = await anthropic.messages.create({
      model,
      max_tokens: 2000,
      temperature: 0,
      system: 'You are a JSON extraction API. Output ONLY a valid JSON array. No markdown, no explanation, no text outside the JSON array.',
      messages: [{ role: 'user', content: userContent }]
    })
    const content = aiMsg.content?.[0]?.text?.trim()
    if (!content) throw new Error('Empty response from Anthropic')

    // Try to find the JSON array. The AI should output a bare array, but sometimes
    // wraps it in code fences. Also handle truncated responses (no closing ] or ```)
    // by taking everything from the first [ to the end and repairing.
    let rawJson = null
    const fenceMatch = content.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
    const arrayMatch = content.match(/(\[[\s\S]*)/)  // greedy — takes all from first [
    if (fenceMatch?.[1]?.trimStart().startsWith('[')) {
      rawJson = fenceMatch[1].trim()
    } else if (arrayMatch) {
      rawJson = arrayMatch[1].trim()
    }
    if (!rawJson) throw new Error('No JSON array returned by AI. Got: ' + content.slice(0, 200))

    // Ensure the array is closed (response may be truncated at max_tokens)
    function closeJson(s) {
      const t = s.trimEnd()
      if (t.endsWith(']')) return t
      // If truncated mid-object, find last complete object and close the array
      const lastComplete = t.lastIndexOf('},')
      if (lastComplete > 0) return t.slice(0, lastComplete + 1) + ']'
      const lastObj = t.lastIndexOf('},\n') > -1 ? t.lastIndexOf('},\n') : t.lastIndexOf('}')
      if (lastObj > 0) return t.slice(0, lastObj + 1) + ']'
      return t + ']'
    }
    rawJson = closeJson(rawJson)

    try { extracted = JSON.parse(rawJson) }
    catch (_) {
      let repaired = rawJson.replace(/,\s*([}\]])/g, '$1').replace(/([{,]\s*)(\w+)\s*:/g, '$1"$2":').replace(/:\s*'([^']*)'/g, ': "$1"').replace(/[\x00-\x1F\x7F]/g, ' ')
      repaired = closeJson(repaired)
      try { extracted = JSON.parse(repaired) }
      catch (e2) {
        const objs = []
        const objRx = /\{[^{}]*"name"[^{}]*"price"[^{}]*\}/g
        let m
        while ((m = objRx.exec(rawJson)) !== null) { try { objs.push(JSON.parse(m[0])) } catch (_) {} }
        if (objs.length === 0) throw new Error('Malformed JSON from AI: ' + rawJson.slice(0, 200))
        extracted = objs
      }
    }
    } // end: if (!extracted.length && userContent !== undefined)
  } catch (e) {
    const errDetail = {
      message: e.message,
      status: e.status,
      error: e.error,
      type: e.constructor?.name,
      stack: e.stack?.split('\n').slice(0,4).join(' | ')
    }
    console.error('[price-list upload] AI extraction error:', JSON.stringify(errDetail))
    if (uploadId) {
      await supabaseAdmin.from('price_list_uploads').update({ status: 'rejected', ai_summary: JSON.stringify({ error: e.message, detail: errDetail }) }).eq('id', uploadId)
    }
    return res.status(500).json({ error: 'AI extraction failed: ' + e.message, detail: errDetail })
  }

  if (!extracted.length) return res.status(422).json({ error: 'No products found in the file.' })

  const _mkOnMatch = await productMatchKeySupported()
  const products = await fetchAllActiveCatalogProducts(_mkOnMatch)
  function normalize(s) { return (s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim() }
  function tokens(s) { return normalize(s).split(' ').filter(t => t.length > 2) }
  const CUT_START_RX = /\b(strip\s*loin|striploin|rib\s*eye|ribeye|cube\s*roll|tenderloin|short\s*loin|sirloin|porterhouse|t-bone|tomahawk|chuck\s*roll|strip|loin|butter|salami|cheese|wagyu)\b/i
  function extractLeadingQualifier(name) {
    const raw = String(name || '').replace(/\s+/g, ' ').trim()
    if (!raw) return ''
    const match = raw.match(CUT_START_RX)
    if (!match || match.index <= 0) return ''
    return normalize(raw.slice(0, match.index))
  }
  function leadingQualifierCompatible(needleName, hayName) {
    const needleQualifier = extractLeadingQualifier(needleName)
    if (!needleQualifier) return true
    const hayQualifier = extractLeadingQualifier(hayName)
    if (!hayQualifier) return false
    return hayQualifier.includes(needleQualifier) || needleQualifier.includes(hayQualifier)
  }
  function scoreProductMatch(needleName, hayName) {
    const needle = normalize(needleName), hay = normalize(hayName)
    if (!needle || !hay) return -1
    if (!leadingQualifierCompatible(needleName, hayName)) return -1
    if (hay === needle) return 1000
    if (hay.includes(needle) && needle.length >= 12) return 950 - Math.max(0, hay.length - needle.length)
    const nt = tokens(needle), ht = tokens(hay)
    if (!nt.length || !ht.length) return -1
    if (nt.length < 3) return -1
    const shared = nt.filter(t => ht.includes(t))
    const needleRatio = shared.length / nt.length
    const hayRatio = shared.length / ht.length
    if (needleRatio < 0.8) return -1
    if ((nt.length >= 4 && hayRatio < 0.45) || (nt.length < 4 && hayRatio < 0.6)) return -1
    return needleRatio * 100 + hayRatio * 10 - Math.abs(ht.length - nt.length)
  }
  function matchProduct(canonical) {
    let best = null, bestScore = -1
    for (const p of products) {
      const score = scoreProductMatch(canonical, p.canonical_name)
      if (score > bestScore) { best = p; bestScore = score }
    }
    return bestScore >= 0 ? best : null
  }
  // Strict matcher: only matches when canonical_name AND default_unit are an
  // exact (case-insensitive, normalized) match. Used for template uploads
  // where the canonical name is deterministic and we don't want fuzzy
  // matches collapsing distinct items.
  // Index the catalog by BOTH the match_key (primary, when the column is live)
  // and the normalized canonical_name (fallback for rows whose match_key isn't
  // backfilled yet). The match_key is the SAME key the products upsert conflicts
  // on, so matching by it means we reuse the existing row's id WITHOUT the upsert
  // later UPDATE-ing (and overwriting) another supplier's catalog row.
  const productsByExactKey = new Map()   // normalize(canonical_name) + unit
  const productsByMatchKey = new Map()   // match_key + unit
  if (useStrictMatching) {
    for (const p of products) {
      const u = (p.default_unit || '').toLowerCase().trim()
      productsByExactKey.set(`${normalize(p.canonical_name)}__${u}`, p)
      if (_mkOnMatch && p.match_key) productsByMatchKey.set(`${p.match_key}__${u}`, p)
    }
  }
  function matchProductStrict(canonical, unit) {
    const u = (unit || '').toLowerCase().trim()
    if (_mkOnMatch) {
      const byMk = productsByMatchKey.get(`${matchKey(canonical)}__${u}`)
      if (byMk) return byMk
    }
    return productsByExactKey.get(`${normalize(canonical)}__${u}`) || null
  }

  const validItems = collapseExtractedItems(extracted)
  const toCreate = []
  const priceRows = []
  // Normalize stock value coming from the AI extractor: number ≥ 0 → kept, null/missing → null.
  const parseStock = (v) => {
    if (v === null || v === undefined || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : null
  }

  for (const item of validItems) {
    const canonicalName = (item.canonical || item.name).trim()
    const category_id = CANON_CATS.includes(item.category) ? item.category : (normalizeCategoryLabel(item.category) || inferCategory(canonicalName))
    const unit = (item.unit || 'kg').trim()
    const product = useStrictMatching
      ? matchProductStrict(canonicalName, unit)
      : matchProduct(canonicalName)
    const stock_qty = parseStock(item.stock)
    if (product) priceRows.push({ supplier_id: supplierId, product_id: product.id, price_php: parseFloat(item.price), stock_qty, unit, supplier_group: normalizeSupplierLabel(item.supplier_group), supplier_subgroup: normalizeSupplierLabel(item.supplier_subgroup), active: true, updated_at: new Date().toISOString() })
    else {
      const meta = inferStructuredProductMeta(canonicalName, unit, item)
      toCreate.push({
        canonical_name: canonicalName,
        match_key: matchKey(canonicalName),
        category_id,
        default_unit: unit,
        active: true,
        ...meta,
        _price: parseFloat(item.price),
        _unit: unit,
        _stock: stock_qty,
        _supplier_group: normalizeSupplierLabel(item.supplier_group),
        _supplier_subgroup: normalizeSupplierLabel(item.supplier_subgroup)
      })
    }
  }

  // ── Basic plan 100-product cap — checked BEFORE creating any products, so a
  // rejected Basic upload never leaks orphan catalog rows (the old check ran
  // AFTER the products upsert). Pro/Corporate are uncapped.
  if (!isAdmin && supplierId && supplierPlan === 'basic') {
    const matchedIdsCap = new Set(priceRows.map(r => r.product_id).filter(Boolean))
    const toCreateKeysCap = new Set(toCreate.map(i => productKey(i.canonical_name, i.default_unit, _mkOnMatch)))
    const existingPrCap = await fetchAllActiveSupplierPriceRows(supplierId)
    const existingIdsCap = new Set((existingPrCap || []).map(r => r.product_id).filter(Boolean))
    const projectedDistinctCap = replaceAll
      ? (matchedIdsCap.size + toCreateKeysCap.size)
      : (new Set([...existingIdsCap, ...matchedIdsCap]).size + toCreateKeysCap.size)
    if (projectedDistinctCap > 100) {
      if (uploadId) await supabaseAdmin.from('price_list_uploads')
        .update({ status: 'rejected', ai_summary: JSON.stringify({ error: 'Basic plan 100-product cap', projected: projectedDistinctCap }) })
        .eq('id', uploadId).catch(() => {})
      return res.status(403).json({
        error: `Basic plan is limited to 100 products. This upload would leave your catalog with ${projectedDistinctCap} indexed products.`,
        code: 'PLAN_PRODUCT_CAP', plan: 'basic', limit: 100,
        current: existingIdsCap.size, projected: projectedDistinctCap, mode: replaceAll ? 'replace' : 'merge'
      })
    }
  }

  let created = 0, insertError = null, upsertError = null
  if (toCreate.length) {
    const schemaSupportsMeta = await productMetadataSchemaSupported()
    const _mkOn = await productMatchKeySupported()
    // Deduplicate by (canonical_name, default_unit) before upsert.
    // The same product can appear with two different prices in one upload;
    // the unique constraint on products(canonical_name, default_unit) would
    // reject the whole batch if we send duplicate rows.
    const uniqMap = new Map()
    for (const item of toCreate) {
      const k = productKey(item.canonical_name, item.default_unit, _mkOn)
      if (!uniqMap.has(k)) uniqMap.set(k, item)
    }
    const uniqueToCreate = Array.from(uniqMap.values())
    const insertPayload = uniqueToCreate.map(({ _price, _unit, _stock, _supplier_group, _supplier_subgroup, ...p }) => {
      if (!_mkOn) delete p.match_key
      if (schemaSupportsMeta) return p
      const { producer, brand, cut_type, grade_spec, origin_series, form_factor, pack_weight, ...legacy } = p
      return legacy
    })
    // Upsert: on conflict (canonical_name, default_unit) update the row so we
    // get back the id whether the product is new or already existed in the catalog.
    const newProducts = []
    for (const batch of chunkArray(insertPayload, SUPABASE_WRITE_CHUNK)) {
      const { data: batchProducts, error: iErr } = await supabaseAdmin.from('products')
        .upsert(batch, { onConflict: _mkOn ? 'match_key,default_unit' : 'canonical_name,default_unit', ignoreDuplicates: false })
        .select(_mkOn ? 'id,canonical_name,default_unit,match_key' : 'id, canonical_name, default_unit')
      if (iErr) {
        insertError = iErr.message
        break
      }
      if (batchProducts?.length) newProducts.push(...batchProducts)
    }
    if (!insertError && newProducts.length) {
      created = newProducts.length
      const idLookup = new Map()
      newProducts.forEach(p => { idLookup.set(productKey(p.canonical_name, p.default_unit, _mkOn), p.id) })
      // Map ALL toCreate items (including duplicate canonicals) to their product_id
      toCreate.forEach(item => {
        const k = productKey(item.canonical_name, item.default_unit, _mkOn)
        const pid = idLookup.get(k)
        if (pid) priceRows.push({ supplier_id: supplierId, product_id: pid, price_php: item._price, stock_qty: item._stock, unit: item._unit, supplier_group: item._supplier_group, supplier_subgroup: item._supplier_subgroup, active: true, updated_at: new Date().toISOString() })
      })
    }
  }

  // ── Price anomaly detection ─────────────────────────────────────────────
  // Compare each new row's price against the median of OTHER suppliers' active
  // prices for the same product (matching unit when possible). Flag if the new
  // price is < 1/3 or > 3x the market median — almost always a unit mistake
  // (e.g. "kg" vs "50kg sack") or an OCR misread.
  const anomalies = []
  if (priceRows.length) {
    const productIds = priceRows.map(r => r.product_id)
    const marketPrices = []
    for (const batch of chunkArray(productIds)) {
      const { data: batchPrices, error: marketErr } = await supabaseAdmin
        .from('supplier_prices')
        .select('product_id, price_php, unit, supplier_id')
        .in('product_id', batch)
        .eq('active', true)
        .neq('supplier_id', supplierId || '')
      if (marketErr) {
        upsertError = 'Could not inspect market prices: ' + marketErr.message
        break
      }
      if (batchPrices?.length) marketPrices.push(...batchPrices)
    }
    if (upsertError) {
      // Skip anomaly inspection entirely if the support query failed.
      // Save-path error handling below will return a real error response.
    } else {
    const byProduct = {}
    ;(marketPrices || []).forEach(mp => {
      if (!byProduct[mp.product_id]) byProduct[mp.product_id] = []
      byProduct[mp.product_id].push(mp)
    })
    const median = (arr) => {
      const s = [...arr].sort((a, b) => a - b)
      const mid = Math.floor(s.length / 2)
      return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
    }
    priceRows.forEach(r => {
      const others = (byProduct[r.product_id] || []).filter(mp => mp.unit === r.unit).map(mp => Number(mp.price_php))
      if (others.length < 2) return
      const med = median(others)
      if (!med) return
      const ratio = r.price_php / med
      if (ratio < 0.33 || ratio > 3) {
        anomalies.push({
          product_id: r.product_id, price: r.price_php, unit: r.unit,
          market_median: med, sample_size: others.length, ratio: Number(ratio.toFixed(2))
        })
      }
    })
    }
  }

  const dedupedPriceRows = collapsePriceRows(priceRows)
  const incomingIds = [...new Set(dedupedPriceRows.map(r => r.product_id))]

  // (The Basic 100-product cap is enforced earlier — BEFORE the products upsert —
  // so a rejected upload doesn't leave orphan catalog rows behind.)

  if (dedupedPriceRows.length && supplierId) {
    // Back up the rows we may delete so a failed insert can be rolled back —
    // there is no DB transaction across PostgREST calls, so a delete-then-failed
    // -insert used to leave the supplier with NO prices. replace = all of the
    // supplier's prices; merge = only the incoming product_ids.
    let _backupMain = []
    {
      let bq = supabaseAdmin.from('supplier_prices').select('*').eq('supplier_id', supplierId)
      if (!replaceAll) bq = bq.in('product_id', incomingIds)
      const { data: _bk } = await bq
      _backupMain = _bk || []
    }
    let deletedOk = false
    if (replaceAll) {
      const { error: deleteErr } = await supabaseAdmin
        .from('supplier_prices')
        .delete()
        .eq('supplier_id', supplierId)
      if (deleteErr) upsertError = 'Could not replace current supplier prices: ' + deleteErr.message
      else deletedOk = true
    } else {
      // Merge semantics: replace only the prices for products present in THIS
      // upload, leaving the supplier's other products (from earlier uploads)
      // intact.
      deletedOk = true
      for (const batch of chunkArray(incomingIds)) {
        const { error: deleteErr } = await supabaseAdmin
          .from('supplier_prices')
          .delete()
          .eq('supplier_id', supplierId)
          .in('product_id', batch)
        if (deleteErr) {
          upsertError = 'Could not clear existing supplier prices: ' + deleteErr.message
          deletedOk = false
          break
        }
      }
    }
    if (!upsertError) {
      for (const batch of chunkArray(dedupedPriceRows, SUPABASE_WRITE_CHUNK)) {
        const { error: uErr } = await supabaseAdmin.from('supplier_prices').insert(batch)
        if (uErr) {
          upsertError = 'Could not save supplier prices: ' + supplierPriceWriteError(uErr)
          break
        }
      }
    }
    // Rollback: if the delete went through but a (possibly partial) insert
    // failed, clear any half-written new rows and restore the original prices,
    // so the supplier never ends up with an emptied or corrupted catalog.
    if (upsertError && deletedOk) {
      if (replaceAll) {
        await supabaseAdmin.from('supplier_prices').delete().eq('supplier_id', supplierId)
      } else {
        for (const batch of chunkArray(incomingIds)) {
          await supabaseAdmin.from('supplier_prices').delete().eq('supplier_id', supplierId).in('product_id', batch)
        }
      }
      for (const batch of chunkArray(_backupMain, SUPABASE_WRITE_CHUNK)) {
        if (batch.length) await supabaseAdmin.from('supplier_prices').insert(batch)
      }
    }
    // A full replace dropped this supplier's previously-listed products that
    // aren't in the new file — prune any that no other supplier still sells so
    // the replace leaves no orphan catalog rows (inflated counts / stale
    // search / dangling comparison groups).
    if (!upsertError && replaceAll) {
      try {
        const _oldIds = [...new Set((_backupMain || []).map(r => r.product_id).filter(Boolean))]
        const _dropped = _oldIds.filter(id => !incomingIds.includes(id))
        if (_dropped.length) await pruneUnreferencedProducts(supabaseAdmin, _dropped)
      } catch (e) { console.warn('[upload] orphan prune failed (non-fatal):', e.message) }
    }
    // Seed comparison_key on this supplier's still-ungrouped products so new
    // items are comparable across suppliers immediately — no manual pass.
    if (!upsertError) {
      try { await fillMissingComparisonKeys(supabaseAdmin, incomingIds) }
      catch (e) { console.warn('[upload] comparison-key fill failed (non-fatal):', e.message) }
    }
  }

  const matched = dedupedPriceRows.length
  if (insertError || upsertError) {
    if (uploadId) {
      await supabaseAdmin.from('price_list_uploads').update({
        status: 'rejected',
        ai_summary: JSON.stringify({
          extracted: extracted.length,
          matched,
          created,
          anomalies: anomalies.length,
          anomaly_details: anomalies.slice(0, 5),
          error: upsertError || insertError
        })
      }).eq('id', uploadId)
    }
    return res.status(500).json({
      error: upsertError || insertError,
      extracted: extracted.length,
      validItems: validItems.length,
      toCreate: toCreate.length,
      matched,
      created,
      anomalies
    })
  }
  if (uploadId) {
    await supabaseAdmin.from('price_list_uploads').update({
      status: anomalies.length ? 'needs_review' : 'needs_review',
      ai_summary: JSON.stringify({ extracted: extracted.length, matched, created, anomalies: anomalies.length, anomaly_details: anomalies.slice(0, 5), error: upsertError || insertError || null })
    }).eq('id', uploadId)
  }

  const anomalyMsg = anomalies.length
    ? ` ⚠ ${anomalies.length} price anomal${anomalies.length === 1 ? 'y' : 'ies'} flagged for review.`
    : ''
  return res.status(201).json({
    message: `Done! ${matched} product${matched !== 1 ? 's' : ''} indexed (${created} new added to catalog)${replaceAll ? ' — your current catalog was replaced with this upload' : ''}.${anomalyMsg}`,
    extracted: extracted.length, validItems: validItems.length, toCreate: toCreate.length, matched, created,
    insertError, upsertError, anomalies, sampleExtracted: extracted.slice(0, 2), mode: replaceAll ? 'replace' : 'merge'
  })
}

function httpsPost(hostname, path, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObj)
    const r = https.request({ hostname, path, method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } }, (rs) => {
      let data = ''
      rs.on('data', c => { data += c })
      rs.on('end', () => { try { resolve({ ok: rs.statusCode >= 200 && rs.statusCode < 300, status: rs.statusCode, body: JSON.parse(data) }) } catch (e) { reject(new Error('Failed to parse response: ' + data.slice(0, 200))) } })
    })
    r.on('error', reject); r.write(body); r.end()
  })
}

// ── 2) access-request-doc (multi-file PDF/img upload to storage) ──────────
async function handleAccessRequestDoc(req, res) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '')
  if (!token) return res.status(401).json({ error: 'Upload authorization required' })
  if (!(await enforce(req, res, { bucket: 'access-request-doc', identifier: clientIp(req), max: 20, windowSec: 3600 }))) return

  const form = formidable({ maxFileSize: 10 * 1024 * 1024, maxFiles: 1 })
  let fields, files
  try { [fields, files] = await form.parse(req) } catch (e) { return res.status(400).json({ error: 'File parse error: ' + e.message }) }
  const requestId = Array.isArray(fields.access_request_id) ? fields.access_request_id[0] : fields.access_request_id
  if (!verifyUploadToken(token, requestId)) return res.status(403).json({ error: 'Invalid or expired upload authorization' })
  const fileArr = Array.isArray(files.file) ? files.file : [files.file].filter(Boolean)
  if (fileArr.length !== 1) return res.status(400).json({ error: 'Exactly one document is required' })
  const file = fileArr[0]
  const allowed = new Set(['application/pdf', 'image/jpeg', 'image/png'])
  if (!allowed.has(file.mimetype) || file.size > 10 * 1024 * 1024) {
    return res.status(400).json({ error: 'Only PDF, JPG or PNG files up to 10 MB are accepted' })
  }
  const { data: ar, error: arErr } = await supabaseAdmin.from('access_requests').select('id, status').eq('id', requestId).single()
  if (arErr || !ar || ar.status !== 'pending') return res.status(403).json({ error: 'Request is not pending' })
  const { count, error: countErr } = await supabaseAdmin.from('access_request_documents').select('id', { count: 'exact', head: true }).eq('access_request_id', requestId)
  if (countErr) return res.status(500).json({ error: 'Could not check document limit' })
  if (count >= 5) return res.status(400).json({ error: 'Document limit reached' })

  const originalName = file.originalFilename || 'document'
  const path = `${requestId}/${crypto.randomUUID()}-${originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`
  const { error: uploadErr } = await supabaseAdmin.storage.from('access-request-docs')
    .upload(path, fs.readFileSync(file.filepath), { contentType: file.mimetype, upsert: false })
  if (uploadErr) return res.status(502).json({ error: 'Document storage failed' })
  const lower = originalName.toLowerCase()
  const documentType = ['bir','dti','sec','mayor','halal','fda'].find(k => lower.includes(k)) || 'other'
  const { error: recordErr } = await supabaseAdmin.from('access_request_documents').insert({
    access_request_id: requestId, document_type: documentType,
    file_name: originalName, file_path: path, file_size_bytes: file.size
  })
  if (recordErr) {
    await supabaseAdmin.storage.from('access-request-docs').remove([path]).catch(() => {})
    return res.status(502).json({ error: 'Document registration failed' })
  }
  return res.status(201).json({ uploaded: 1 })
}

// ── 3) supplier-logo (auth-gated image upload) ────────────────────────────
async function handleSupplierLogo(req, res) {
  const auth = await requireAuth(req, res)
  if (!auth) return

  const ALLOWED = new Set(['image/png','image/jpeg','image/webp','image/svg+xml'])
  const form = formidable({ maxFileSize: 2 * 1024 * 1024, maxFiles: 1 })
  let fields, files
  try { [fields, files] = await form.parse(req) } catch (e) { return res.status(400).json({ error: 'File parse error: ' + e.message }) }
  // supplier_id may come as a URL query param (?supplier_id=...) or as a form field
  const supplierId = req.query.supplier_id ||
    (Array.isArray(fields.supplier_id) ? fields.supplier_id[0] : fields.supplier_id)
  if (!supplierId) return res.status(400).json({ error: 'supplier_id is required' })

  if (!['admin', 'super_admin'].includes(auth.profile.role)) {
    const ownSupplier = await resolveSupplierMembership(supabaseAdmin, auth.user.id, auth.user.email)
    const ownsSupplier = ownSupplier?.supplier_id === supplierId
    if (!ownsSupplier) return res.status(403).json({ error: 'You can only upload a logo for your own supplier' })
  }

  const file = (Array.isArray(files.file) ? files.file : [files.file].filter(Boolean))[0]
  if (!file) return res.status(400).json({ error: 'No file provided' })
  if (!ALLOWED.has(file.mimetype)) return res.status(400).json({ error: `Unsupported file type: ${file.mimetype}` })

  const buffer = fs.readFileSync(file.filepath)
  const ext = (file.originalFilename || 'logo').split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '') || 'png'
  const storagePath = `${supplierId}/logo-${Date.now()}.${ext}`
  const { error: upErr } = await supabaseAdmin.storage.from('supplier-assets')
    .upload(storagePath, buffer, { contentType: file.mimetype, upsert: false })
  fs.unlinkSync(file.filepath)
  if (upErr) return res.status(500).json({ error: 'Storage upload failed: ' + upErr.message })
  const { data: { publicUrl } } = supabaseAdmin.storage.from('supplier-assets').getPublicUrl(storagePath)
  const { error: dbErr } = await supabaseAdmin.from('suppliers').update({ logo_url: publicUrl, updated_at: new Date().toISOString() }).eq('id', supplierId)
  if (dbErr) {
    if (/column .*logo_url.* does not exist/i.test(dbErr.message)) {
      return res.status(500).json({ error: 'Run migrations/photos.sql in Supabase to add the logo_url column', detail: dbErr.message })
    }
    return res.status(500).json({ error: 'DB update failed: ' + dbErr.message })
  }
  return res.status(201).json({ logo_url: publicUrl, path: storagePath })
}

// ── 4) product-image (auth-gated image upload) ────────────────────────────
async function handleProductImage(req, res) {
  const auth = await requireAuth(req, res)
  if (!auth) return
  if (!['admin', 'super_admin', 'supplier'].includes(auth.profile.role)) {
    return res.status(403).json({ error: 'Only suppliers and admins can upload product images' })
  }
  const ALLOWED = new Set(['image/png','image/jpeg','image/webp'])
  const form = formidable({ maxFileSize: 2 * 1024 * 1024, maxFiles: 1 })
  let fields, files
  try { [fields, files] = await form.parse(req) } catch (e) { return res.status(400).json({ error: 'File parse error: ' + e.message }) }
  const productId = Array.isArray(fields.product_id) ? fields.product_id[0] : fields.product_id
  if (!productId) return res.status(400).json({ error: 'product_id is required' })

  const file = (Array.isArray(files.file) ? files.file : [files.file].filter(Boolean))[0]
  if (!file) return res.status(400).json({ error: 'No file provided' })
  if (!ALLOWED.has(file.mimetype)) return res.status(400).json({ error: `Unsupported file type: ${file.mimetype}` })

  const { data: prod, error: prodErr } = await supabaseAdmin.from('products').select('id, canonical_name').eq('id', productId).single()
  if (prodErr || !prod) return res.status(404).json({ error: 'Product not found' })

  const buffer = fs.readFileSync(file.filepath)
  const ext = (file.originalFilename || 'image').split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg'
  const storagePath = `${productId}/${Date.now()}.${ext}`
  const { error: upErr } = await supabaseAdmin.storage.from('product-images')
    .upload(storagePath, buffer, { contentType: file.mimetype, upsert: false })
  fs.unlinkSync(file.filepath)
  if (upErr) return res.status(500).json({ error: 'Storage upload failed: ' + upErr.message })
  const { data: { publicUrl } } = supabaseAdmin.storage.from('product-images').getPublicUrl(storagePath)
  const { error: dbErr } = await supabaseAdmin.from('products').update({ image_url: publicUrl }).eq('id', productId)
  if (dbErr) {
    if (/column .*image_url.* does not exist/i.test(dbErr.message)) {
      return res.status(500).json({ error: 'Run migrations/photos.sql in Supabase to add the image_url column', detail: dbErr.message })
    }
    return res.status(500).json({ error: 'DB update failed: ' + dbErr.message })
  }
  return res.status(201).json({ image_url: publicUrl, path: storagePath })
}
