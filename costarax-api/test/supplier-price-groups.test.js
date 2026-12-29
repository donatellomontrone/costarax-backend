const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

// Exercise the production CSV parser without loading its HTTP/Supabase dependencies.
const source = fs.readFileSync(path.join(__dirname, '../api/upload/[type].js'), 'utf8')
const start = source.indexOf('function parseCsvAll(')
const end = source.indexOf('// ── 1) price-list', start)
const parser = vm.runInNewContext(`${source.slice(start, end)}\nparseCostaraxTemplate`, {
  normalizeCategoryLabel: value => value === 'meat' ? 'meat' : null,
  inferCategory: () => 'dry',
  console: { log() {} },
})

test('CSV preview parser preserves supplier group and subgroup separately from canonical category', () => {
  const csv = 'product_name,unit,price_php,category,supplier_group,supplier_subgroup\n' +
    'Chicken Breast,kg,380,meat,"Meat, poultry & dairy",Chicken\n' +
    'Frozen Shrimp,box,1250,seafood,Imported meat & frozen,"Frozen seafood · per box"\n'
  const items = parser(csv, 'Curated Foods')
  assert.equal(items.length, 2)
  assert.equal(items[0].category, 'meat')
  assert.equal(items[0].supplier_group, 'Meat, poultry & dairy')
  assert.equal(items[0].supplier_subgroup, 'Chicken')
  assert.equal(items[1].supplier_group, 'Imported meat & frozen')
  assert.equal(items[1].supplier_subgroup, 'Frozen seafood · per box')
})

test('older templates remain valid with empty supplier grouping', () => {
  const items = parser('product_name,unit,price_php,category\nOlive Oil,L,420,dry\n', 'Supplier')
  assert.equal(items.length, 1)
  assert.equal(items[0].supplier_group, null)
  assert.equal(items[0].supplier_subgroup, null)
})
