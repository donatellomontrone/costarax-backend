-- Supplier-specific organization; shared products keep their canonical category.
ALTER TABLE public.supplier_prices
  ADD COLUMN IF NOT EXISTS supplier_group text,
  ADD COLUMN IF NOT EXISTS supplier_subgroup text;

COMMENT ON COLUMN public.supplier_prices.supplier_group IS
  'Group label from this supplier price list; independent of products.category_id.';
COMMENT ON COLUMN public.supplier_prices.supplier_subgroup IS
  'Subgroup label from this supplier price list; independent of products.category_id.';
