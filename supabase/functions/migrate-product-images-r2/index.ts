import { corsHeaders } from "../_shared/cors.ts";
import { getR2Config, putR2Object } from "../_shared/r2.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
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
      return json({ error: "Supabase environment is not configured." }, 500);
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Missing authorization." }, 401);

    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { Authorization: authHeader, apikey: anonKey },
    });
    if (!userRes.ok) return json({ error: "Invalid session." }, 401);
    const user = (await userRes.json()) as { id?: string };
    if (!user.id) return json({ error: "Invalid session." }, 401);

    const roleRes = await fetch(`${supabaseUrl}/rest/v1/rpc/has_role`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _user_id: user.id, _role: "admin" }),
    });
    if (!(await roleRes.json())) {
      return json({ error: "Admin access required." }, 403);
    }

    const r2 = getR2Config();
    if (!r2) {
      return json({ error: "Cloudflare R2 is not configured." }, 503);
    }

    const productsRes = await fetch(
      `${supabaseUrl}/rest/v1/products?select=id,images`,
      {
        headers: {
          Authorization: `Bearer ${serviceRoleKey}`,
          apikey: serviceRoleKey,
        },
      },
    );
    const products = (await productsRes.json()) as Array<{ id: string; images: string[] | null }>;

    let migrated = 0;
    let skipped = 0;
    const failures: Array<{ product_id: string; url: string; error: string }> = [];

    for (const product of products) {
      const current = product.images || [];
      const next: string[] = [];
      let changed = false;

      for (const url of current) {
        if (!url.includes("/storage/v1/object/public/product-images/")) {
          next.push(url);
          skipped += 1;
          continue;
        }

        try {
          const fileRes = await fetch(url);
          if (!fileRes.ok) {
            throw new Error(`Could not download source image (${fileRes.status})`);
          }
          const bytes = new Uint8Array(await fileRes.arrayBuffer());
          const contentType = fileRes.headers.get("content-type") || "image/jpeg";
          const originalName = url.split("/").pop() || "image.jpg";
          const key = `products/${originalName}`;
          const publicUrl = await putR2Object(r2, key, bytes, contentType);
          next.push(publicUrl);
          migrated += 1;
          changed = true;
        } catch (error) {
          next.push(url);
          failures.push({
            product_id: product.id,
            url,
            error: error instanceof Error ? error.message : "Migration failed",
          });
        }
      }

      if (changed) {
        const updateRes = await fetch(`${supabaseUrl}/rest/v1/products?id=eq.${product.id}`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${serviceRoleKey}`,
            apikey: serviceRoleKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ images: next }),
        });
        if (!updateRes.ok) {
          failures.push({
            product_id: product.id,
            url: "",
            error: `Could not update product images (${updateRes.status})`,
          });
        }
      }
    }

    return json({
      ok: failures.length === 0,
      products: products.length,
      migrated,
      skipped,
      failures,
    });
  } catch (error) {
    console.error("migrate-product-images-r2 error:", error);
    return json(
      { error: error instanceof Error ? error.message : "Image migration failed." },
      500,
    );
  }
});
