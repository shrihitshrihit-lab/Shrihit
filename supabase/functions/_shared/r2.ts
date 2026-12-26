export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  publicBaseUrl: string;
}

export const getR2Config = (): R2Config | null => {
  const accountId = Deno.env.get("R2_ACCOUNT_ID")?.trim();
  const accessKeyId = Deno.env.get("R2_ACCESS_KEY_ID")?.trim();
  const secretAccessKey = Deno.env.get("R2_SECRET_ACCESS_KEY")?.trim();
  const bucket = Deno.env.get("R2_BUCKET")?.trim();
  const publicBaseUrl = Deno.env.get("R2_PUBLIC_BASE_URL")?.trim()?.replace(/\/$/, "");

  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicBaseUrl) {
    return null;
  }

  return { accountId, accessKeyId, secretAccessKey, bucket, publicBaseUrl };
};

const encoder = new TextEncoder();

const toHex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const sha256Hex = async (data: BufferSource | string) => {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
};

const hmac = async (key: BufferSource, data: string) => {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
};

const getSigningKey = async (secret: string, dateStamp: string) => {
  const kDate = await hmac(encoder.encode(`AWS4${secret}`), dateStamp);
  const kRegion = await hmac(kDate, "auto");
  const kService = await hmac(kRegion, "s3");
  return hmac(kService, "aws4_request");
};

const amzDates = () => {
  const now = new Date();
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
};

async function signedR2Fetch(
  config: R2Config,
  method: "PUT" | "DELETE",
  key: string,
  body?: Uint8Array,
  contentType?: string,
) {
  const host = `${config.accountId}.r2.cloudflarestorage.com`;
  const canonicalUri = `/${config.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const { amzDate, dateStamp } = amzDates();
  const payloadHash = await sha256Hex(body ?? new Uint8Array());
  const headers: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (contentType) headers["content-type"] = contentType;

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headers[name]}\n`).join("");
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalRequest = [
    method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = await getSigningKey(config.secretAccessKey, dateStamp);
  const signature = toHex(await hmac(signingKey, stringToSign));
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return fetch(`https://${host}${canonicalUri}`, {
    method,
    headers: {
      ...headers,
      Authorization: authorization,
    },
    body,
  });
}

export const r2PublicUrl = (config: R2Config, key: string) =>
  `${config.publicBaseUrl}/${key.split("/").map(encodeURIComponent).join("/")}`;

export async function putR2Object(
  config: R2Config,
  key: string,
  body: Uint8Array,
  contentType: string,
) {
  const response = await signedR2Fetch(config, "PUT", key, body, contentType);
  if (!response.ok) {
    throw new Error(`Cloudflare upload failed (${response.status}): ${await response.text()}`);
  }
  return r2PublicUrl(config, key);
}

export async function deleteR2Object(config: R2Config, key: string) {
  const response = await signedR2Fetch(config, "DELETE", key);
  if (!response.ok && response.status !== 404) {
    throw new Error(`Cloudflare delete failed (${response.status}): ${await response.text()}`);
  }
}

export const keyFromPublicUrl = (config: R2Config, url: string) => {
  if (!url.startsWith(`${config.publicBaseUrl}/`)) return null;
  return decodeURIComponent(url.slice(config.publicBaseUrl.length + 1));
};
