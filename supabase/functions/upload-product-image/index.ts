import { corsHeaders } from "../_shared/cors.ts";
import { deleteR2Object, getR2Config, keyFromPublicUrl, putR2Object } from "../_shared/r2.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function requireAdmin(req: Request) {
  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")?.trim();
  if (!supabaseUrl || !serviceRoleKey || !anonKey) {
    return { error: json({ error: "Supabase environment is not configured." }, 500) };
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    return { error: json({ error: "Missing authorization." }, 401) };
  }

  const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { Authorization: authHeader, apikey: anonKey },
  });
  if (!userRes.ok) {
    return { error: json({ error: "Invalid session." }, 401) };
  }
  const user = (await userRes.json()) as { id?: string };
  if (!user.id) {
    return { error: json({ error: "Invalid session." }, 401) };
  }

  const roleRes = await fetch(`${supabaseUrl}/rest/v1/rpc/has_role`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${serviceRoleKey}`,
      apikey: serviceRoleKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ _user_id: user.id, _role: "admin" }),
  });
  const isAdmin = await roleRes.json();
  if (!isAdmin) {
    return { error: json({ error: "Admin access required." }, 403) };
  }

  return { supabaseUrl, serviceRoleKey };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const auth = await requireAdmin(req);
    if ("error" in auth && auth.error) return auth.error;

    const r2 = getR2Config();
    if (!r2) {
      return json({ error: "Cloudflare R2 is not configured.", configured: false }, 503);
    }

    const contentType = req.headers.get("content-type") || "";

    if (contentType.includes("application/json")) {
      const payload = (await req.json()) as { action?: string; url?: string };
      if (payload.action !== "delete" || !payload.url) {
        return json({ error: "Delete requests need action=delete and url." }, 400);
      }
      const key = keyFromPublicUrl(r2, payload.url);
      if (key) await deleteR2Object(r2, key);
      return json({ ok: true });
    }

    const fileName = req.headers.get("x-file-name")?.trim();
    const fileType = req.headers.get("x-file-type")?.trim() || "application/octet-stream";
    if (!fileName) {
      return json({ error: "x-file-name header is required." }, 400);
    }

    const bytes = new Uint8Array(await req.arrayBuffer());
    if (!bytes.byteLength) {
      return json({ error: "Empty image upload." }, 400);
    }
    if (bytes.byteLength > 5 * 1024 * 1024) {
      return json({ error: "Please upload images smaller than 5MB." }, 400);
    }

    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "");
    const key = `products/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${safeName}`;
    const publicUrl = await putR2Object(r2, key, bytes, fileType);
    return json({ url: publicUrl, key });
  } catch (error) {
    console.error("upload-product-image error:", error);
    return json(
      { error: error instanceof Error ? error.message : "Image upload failed." },
      500,
    );
  }
});
