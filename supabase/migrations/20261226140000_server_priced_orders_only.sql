-- Orders and line items are now created by the create-shop-order Edge Function
-- using catalogue prices. Customers can no longer insert their own priced rows.

DROP POLICY IF EXISTS "Users can create their own orders" ON public.orders;
DROP POLICY IF EXISTS "Users can create their own order items" ON public.order_items;
