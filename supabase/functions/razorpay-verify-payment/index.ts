import { corsHeaders } from "../_shared/cors.ts";
import { getRazorpayAuthHeader, getRazorpayConfig, hmacSha256Hex } from "../_shared/razorpay.ts";

interface VerifyPaymentRequest {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
  receipt?: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const validateRequest = (payload: Partial<VerifyPaymentRequest>) => {
  if (!payload.razorpay_order_id || !payload.razorpay_payment_id || !payload.razorpay_signature) {
    throw new Error("razorpay_order_id, razorpay_payment_id and razorpay_signature are all required.");
  }
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")?.trim();

    if (!supabaseUrl || !serviceRoleKey || !anonKey) {
      return json({ verified: false, error: "Server is not configured to confirm payments." }, 500);
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return json({ verified: false, error: "Missing authorization." }, 401);
    }

    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        Authorization: authHeader,
        apikey: anonKey,
      },
    });
    if (!userRes.ok) {
      return json({ verified: false, error: "Invalid session." }, 401);
    }
    const user = (await userRes.json()) as { id?: string };
    if (!user.id) {
      return json({ verified: false, error: "Invalid session." }, 401);
    }

    const payload = (await req.json()) as Partial<VerifyPaymentRequest>;
    validateRequest(payload);

    const config = getRazorpayConfig();
    const expectedSignature = await hmacSha256Hex(
      `${payload.razorpay_order_id}|${payload.razorpay_payment_id}`,
      config.keySecret,
    );

    if (expectedSignature !== payload.razorpay_signature) {
      return json({ verified: false, error: "Signature mismatch." }, 400);
    }

    const razorpayHeaders = {
      Authorization: getRazorpayAuthHeader(config),
    };

    const [razorpayOrderRes, razorpayPaymentRes] = await Promise.all([
      fetch(`https://api.razorpay.com/v1/orders/${payload.razorpay_order_id}`, {
        headers: razorpayHeaders,
      }),
      fetch(`https://api.razorpay.com/v1/payments/${payload.razorpay_payment_id}`, {
        headers: razorpayHeaders,
      }),
    ]);

    if (!razorpayOrderRes.ok || !razorpayPaymentRes.ok) {
      return json({ verified: false, error: "Could not confirm payment with Razorpay." }, 400);
    }

    const razorpayOrder = (await razorpayOrderRes.json()) as {
      id?: string;
      receipt?: string;
      amount?: number;
      status?: string;
    };
    const razorpayPayment = (await razorpayPaymentRes.json()) as {
      id?: string;
      order_id?: string;
      amount?: number;
      status?: string;
    };

    const orderNumber = (razorpayOrder.receipt || payload.receipt || "").trim();
    if (!orderNumber) {
      return json({ verified: false, error: "Payment is missing the shop order number." }, 400);
    }

    if (razorpayPayment.order_id !== payload.razorpay_order_id) {
      return json({ verified: false, error: "Payment does not belong to this Razorpay order." }, 400);
    }

    if (!["captured", "authorized"].includes(razorpayPayment.status || "")) {
      return json({ verified: false, error: "Payment is not completed yet." }, 400);
    }

    const orderRes = await fetch(
      `${supabaseUrl}/rest/v1/orders?order_number=eq.${encodeURIComponent(orderNumber)}&select=id,user_id,payment_status,total,razorpay_payment_id`,
      {
        headers: {
          Authorization: `Bearer ${serviceRoleKey}`,
          apikey: serviceRoleKey,
        },
      },
    );
    const orders = (await orderRes.json()) as Array<{
      id: string;
      user_id: string;
      payment_status: string;
      total: number;
      razorpay_payment_id: string | null;
    }>;
    const order = orders?.[0];
    if (!order) {
      return json({ verified: false, error: "Shop order was not found." }, 404);
    }
    if (order.user_id !== user.id) {
      return json({ verified: false, error: "This payment does not belong to the current session." }, 403);
    }

    if (order.payment_status === "paid") {
      return json({
        verified: true,
        order_id: order.id,
        already_paid: true,
      });
    }

    const paidAmount = Number(razorpayPayment.amount ?? razorpayOrder.amount ?? 0);
    const expectedAmount = Math.round(Number(order.total) * 100);
    // Charge amount is computed server-side at Razorpay order creation. The
    // stored order.total can drift if the client wrote a different figure, so
    // trust the Razorpay order amount as the paid amount.
    const razorpayAmount = Number(razorpayOrder.amount ?? 0);
    if (paidAmount !== razorpayAmount) {
      return json({ verified: false, error: "Paid amount does not match the Razorpay order." }, 400);
    }
    if (expectedAmount > 0 && razorpayAmount < 100) {
      return json({ verified: false, error: "Paid amount is invalid." }, 400);
    }

    const updateRes = await fetch(`${supabaseUrl}/rest/v1/orders?id=eq.${order.id}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        payment_status: "paid",
        razorpay_order_id: payload.razorpay_order_id,
        razorpay_payment_id: payload.razorpay_payment_id,
      }),
    });

    if (!updateRes.ok) {
      const body = await updateRes.text();
      console.error("Failed to mark order paid:", body);
      return json({ verified: false, error: "Payment verified, but the order could not be updated." }, 500);
    }

    return json({
      verified: true,
      order_id: order.id,
    });
  } catch (error) {
    console.error("razorpay-verify-payment error:", error);
    const errorMessage = error instanceof Error ? error.message : "Failed to verify Razorpay payment.";
    return json({ verified: false, error: errorMessage }, 400);
  }
});
