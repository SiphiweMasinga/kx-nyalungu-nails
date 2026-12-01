// Yoco Checkout API helpers. Docs: https://developer.yoco.com/guides/online-payments
// Secrets: YOCO_SECRET_KEY (sk_test_… or sk_live_…) and YOCO_WEBHOOK_SECRET (whsec_…, returned once
// when the webhook is registered).

const API = "https://payments.yoco.com/api";

export function yocoConfigured(): boolean {
  return Boolean(Deno.env.get("YOCO_SECRET_KEY") && Deno.env.get("YOCO_WEBHOOK_SECRET"));
}

// "live" or "test", from the secret key's prefix. Webhook events from the other mode are ignored.
export function yocoMode(): "live" | "test" {
  return (Deno.env.get("YOCO_SECRET_KEY") ?? "").startsWith("sk_live_") ? "live" : "test";
}

export async function createCheckout(options: {
  amountCents: number;
  bookingId: string;
  successUrl: string;
  cancelUrl: string;
  failureUrl: string;
  description: string;
}): Promise<string> {
  const response = await fetch(`${API}/checkouts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${Deno.env.get("YOCO_SECRET_KEY")}`,
      "Content-Type": "application/json",
      // Same booking → same checkout if this request is retried.
      "Idempotency-Key": options.bookingId,
    },
    body: JSON.stringify({
      amount: options.amountCents,
      currency: "ZAR",
      successUrl: options.successUrl,
      cancelUrl: options.cancelUrl,
      failureUrl: options.failureUrl,
      externalId: options.bookingId,
      metadata: { bookingId: options.bookingId, description: options.description },
      // Yoco's minimum; matches the 30-minute hold on unpaid bookings (plus a little slack).
      expiresAt: new Date(Date.now() + 31 * 60_000).toISOString(),
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.redirectUrl) {
    throw new Error(`Yoco checkout failed (${response.status}): ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body.redirectUrl as string;
}

function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

function bytesToBase64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Verifies a webhook: HMAC-SHA256 over "id.timestamp.body" with the base64-decoded whsec_ secret.
export async function verifyWebhook(headers: Headers, rawBody: string): Promise<boolean> {
  const secret = Deno.env.get("YOCO_WEBHOOK_SECRET") ?? "";
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatures = headers.get("webhook-signature");
  if (!secret.startsWith("whsec_") || !id || !timestamp || !signatures) return false;
  // Reject old or future-dated events (replay protection).
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 180) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    base64ToBytes(secret.slice("whsec_".length)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = bytesToBase64(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`)),
  );
  return signatures
    .split(" ")
    .map((entry) => entry.split(",")[1] ?? "")
    .some((signature) => timingSafeEqual(signature, expected));
}
