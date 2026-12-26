import { corsHeaders } from "../_shared/cors.ts";

interface CartLine {
  product_id: string;
  quantity: number;
}

interface CreateShopOrderRequest {
  customer_email?: string;
  coupon_code?: string | null;
  shipping_address: {
    full_name?: string;
    phone?: string;
    email?: string;
    address_line1?: string;
    city?: string;
    state?: string;
    pincode?: string;
  };
  items: CartLine[];
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const serviceHeaders = (serviceRoleKey: string) => ({
  Authorization: `Bearer ${serviceRoleKey}`,
  apikey: serviceRoleKey,
  "Content-Type": "application/json",
});

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")?.trim();
    if (!supabaseUrl || !serviceRoleKey || !anonKey) {
      return json({ error: "Server is not configured to create orders." }, 500);
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Missing authorization." }, 401);

    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { Authorization: authHeader, apikey: anonKey },
    });
    if (!userRes.ok) return json({ error: "Invalid session." }, 401);
    const user = (await userRes.json()) as { id?: string };
    if (!user.id) return json({ error: "Invalid session." }, 401);

    const payload = (await req.json()) as Partial<CreateShopOrderRequest>;
    const address = payload.shipping_address || {};
    const requiredAddress = ["full_name", "phone", "address_line1", "city", "state", "pincode"] as const;
    if (requiredAddress.some((field) => !String(address[field] || "").trim())) {
      return json({ error: "Shipping address is incomplete." }, 400);
    }

    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    if (!rawItems.length) return json({ error: "Cart is empty." }, 400);

    const merged = new Map<string, number>();
    for (const item of rawItems) {
      const productId = String(item?.product_id || "").trim();
      const quantity = Number(item?.quantity);
      if (!productId || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
        return json({ error: "Cart contains an invalid item." }, 400);
      }
      merged.set(productId, (merged.get(productId) || 0) + quantity);
    }

    const productIds = [...merged.keys()];
    const productsUrl = new URL(`${supabaseUrl}/rest/v1/products`);
    productsUrl.searchParams.set("id", `in.(${productIds.join(",")})`);
    productsUrl.searchParams.set(
      "select",
      "id,name,price,images,is_active,in_stock,stock_qty,free_shipping",
    );
    const productsRes = await fetch(productsUrl.toString(), {
      headers: serviceHeaders(serviceRoleKey),
    });
    if (!productsRes.ok) return json({ error: "Could not load catalogue prices." }, 500);

    const products = (await productsRes.json()) as Array<{
      id: string;
      name: string;
      price: number;
      images: string[] | null;
      is_active: boolean;
      in_stock: boolean;
      stock_qty: number;
      free_shipping: boolean;
    }>;
    const productById = new Map(products.map((product) => [product.id, product]));

    let subtotal = 0;
    let everyItemShipsFree = true;
    const orderItems: Array<{
      product_id: string;
      product_name: string;
      product_image: string | null;
      quantity: number;
      price: number;
    }> = [];

    for (const [productId, quantity] of merged.entries()) {
      const product = productById.get(productId);
      if (!product || !product.is_active) {
        return json({ error: "One of the products is no longer available." }, 400);
      }
      if (!product.in_stock || Number(product.stock_qty) < quantity) {
        return json({ error: `${product.name} does not have enough stock.` }, 400);
      }
      const price = Number(product.price);
      subtotal += price * quantity;
      if (!product.free_shipping) everyItemShipsFree = false;
      orderItems.push({
        product_id: product.id,
        product_name: product.name,
        product_image: product.images?.[0] || null,
        quantity,
        price,
      });
    }

    const settingsRes = await fetch(
      `${supabaseUrl}/rest/v1/store_settings?id=eq.1&select=shipping_cost,free_shipping_threshold,razorpay_enabled`,
      { headers: serviceHeaders(serviceRoleKey) },
    );
    const settingsRows = settingsRes.ok
      ? ((await settingsRes.json()) as Array<{
          shipping_cost: number;
          free_shipping_threshold: number;
          razorpay_enabled: boolean;
        }>)
      : [];
    const settings = settingsRows[0];
    if (settings && settings.razorpay_enabled === false) {
      return json({ error: "Online payment is currently disabled." }, 400);
    }

    const shippingCost = Number(settings?.shipping_cost ?? 80);
    const freeShippingThreshold = Number(settings?.free_shipping_threshold ?? 299);
    const shipping =
      everyItemShipsFree || subtotal >= freeShippingThreshold ? 0 : shippingCost;

    let discount = 0;
    const couponCode = payload.coupon_code?.trim() || null;
    if (couponCode) {
      const couponRes = await fetch(`${supabaseUrl}/rest/v1/rpc/validate_coupon`, {
        method: "POST",
        headers: serviceHeaders(serviceRoleKey),
        body: JSON.stringify({ _code: couponCode, _subtotal: subtotal }),
      });
      const couponRows = couponRes.ok
        ? ((await couponRes.json()) as Array<{ valid: boolean; discount: number; reason?: string }>)
        : [];
      const coupon = Array.isArray(couponRows) ? couponRows[0] : null;
      if (!coupon?.valid) {
        return json({ error: coupon?.reason || "This coupon code is not valid." }, 400);
      }
      discount = Number(coupon.discount) || 0;
    }

    const total = Math.max(0, subtotal + shipping - discount);
    const orderNumber = `ORD-${Date.now()}-${crypto.randomUUID().slice(0, 5).toUpperCase()}`;
    const customerEmail = (payload.customer_email || address.email || "").trim() || null;

    const orderInsert = await fetch(`${supabaseUrl}/rest/v1/orders`, {
      method: "POST",
      headers: { ...serviceHeaders(serviceRoleKey), Prefer: "return=representation" },
      body: JSON.stringify({
        user_id: user.id,
        order_number: orderNumber,
        payment_method: "razorpay",
        payment_status: "pending",
        status: "pending",
        subtotal,
        shipping_cost: shipping,
        total,
        coupon_code: couponCode,
        discount_amount: discount,
        customer_email: customerEmail,
        shipping_address: {
          full_name: String(address.full_name).trim(),
          phone: String(address.phone).trim(),
          email: customerEmail,
          address_line1: String(address.address_line1).trim(),
          city: String(address.city).trim(),
          state: String(address.state).trim(),
          pincode: String(address.pincode).trim(),
        },
      }),
    });

    if (!orderInsert.ok) {
      console.error("order insert failed", await orderInsert.text());
      return json({ error: "Could not save the order." }, 500);
    }

    const created = ((await orderInsert.json()) as Array<{ id: string; order_number: string; total: number }>)[0];
    const itemsInsert = await fetch(`${supabaseUrl}/rest/v1/order_items`, {
      method: "POST",
      headers: serviceHeaders(serviceRoleKey),
      body: JSON.stringify(orderItems.map((item) => ({ ...item, order_id: created.id }))),
    });

    if (!itemsInsert.ok) {
      console.error("order items insert failed", await itemsInsert.text());
      await fetch(`${supabaseUrl}/rest/v1/orders?id=eq.${created.id}`, {
        method: "DELETE",
        headers: serviceHeaders(serviceRoleKey),
      });
      return json({ error: "Could not save the order items." }, 500);
    }

    return json({
      id: created.id,
      order_number: created.order_number,
      subtotal,
      shipping_cost: shipping,
      discount_amount: discount,
      total,
    });
  } catch (error) {
    console.error("create-shop-order error:", error);
    return json(
      { error: error instanceof Error ? error.message : "Could not create the order." },
      500,
    );
  }
});
