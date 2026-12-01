// Paystack helpers. Docs: https://paystack.com/docs/payments/accept-payments/
// Secret: PAYSTACK_SECRET_KEY (sk_test_… or sk_live_…). The same key signs webhooks.

const API = "https://api.paystack.co";

export function paystackConfigured(): boolean {
  return Boolean(Deno.env.get("PAYSTACK_SECRET_KEY"));
}

const authHeader = () => ({ Authorization: `Bearer ${Deno.env.get("PAYSTACK_SECRET_KEY")}` });

// Starts a payment and returns the Paystack checkout page to send the client to.
export async function initializeTransaction(options: {
  amountCents: number;
  email: string;
  reference: string;
  callbackUrl: string;
  bookingId: string;
  description: string;
}): Promise<string> {
  const response = await fetch(`${API}/transaction/initialize`, {
    method: "POST",
    headers: { ...authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify({
      amount: options.amountCents, // ZAR in cents
      currency: "ZAR",
      email: options.email,
      reference: options.reference,
      callback_url: options.callbackUrl,
      metadata: {
        booking_id: options.bookingId,
        cancel_action: `${options.callbackUrl}&cancelled=1`,
        custom_fields: [
          { display_name: "Booking", variable_name: "booking", value: options.description },
        ],
      },
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.status || !body.data?.authorization_url) {
    throw new Error(`Paystack initialize failed (${response.status}): ${body.message ?? ""}`);
  }
  return body.data.authorization_url as string;
}

// Asks Paystack directly what happened to a payment (used after a webhook, as a second check).
export async function verifyTransaction(reference: string) {
  const response = await fetch(`${API}/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: authHeader(),
  });
  const body = await response.json().catch(() => ({}));
  return response.ok && body.status ? body.data : null;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Paystack signs the raw body with HMAC-SHA512 using the secret key, hex-encoded, in x-paystack-signature.
export async function verifyWebhook(headers: Headers, rawBody: string): Promise<boolean> {
  const secret = Deno.env.get("PAYSTACK_SECRET_KEY") ?? "";
  const signature = headers.get("x-paystack-signature") ?? "";
  if (!secret || !signature) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const expected = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(signature.toLowerCase(), expected);
}
