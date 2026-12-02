-- Flat ₹80 shipping below ₹299; free shipping at ₹299 and above.
UPDATE public.store_settings
SET
  shipping_cost = 80,
  free_shipping_threshold = 299
WHERE id = 1;

ALTER TABLE public.store_settings
  ALTER COLUMN shipping_cost SET DEFAULT 80,
  ALTER COLUMN free_shipping_threshold SET DEFAULT 299;
