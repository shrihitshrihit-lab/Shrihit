-- Customers may create a pending order, but they must not be able to mark it
-- paid or change totals/status themselves. Payment confirmation is done by the
-- razorpay-verify-payment Edge Function using the service role.

DROP POLICY IF EXISTS "Users can update their own orders" ON public.orders;

DROP POLICY IF EXISTS "Users can create their own orders" ON public.orders;
CREATE POLICY "Users can create their own orders"
ON public.orders FOR INSERT
WITH CHECK (
  auth.uid() = user_id
  AND payment_status = 'pending'
  AND status = 'pending'
);
