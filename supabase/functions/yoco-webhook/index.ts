// Yoco webhook handler. Yoco calls this after a checkout payment. We confirm the booking only
// when all checks pass: 1. the signature is valid and recent, 2. the event is a succeeded payment
// in the same mode (test/live) as our key, 3. the booking exists and the amount matches its deposit.
// Docs: https://developer.yoco.com/guides/online-payments/webhooks/verifying-the-events
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { centsToRand } from "../_shared/payfast.ts";
import { verifyWebhook, yocoMode } from "../_shared/yoco.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

// Yoco retries anything that isn't 2xx, so checks that will never pass still answer 200.
const ok = () => new Response("OK", { status: 200 });

Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const raw = await request.text();

  // 1. Signature
  if (!(await verifyWebhook(request.headers, raw))) {
    console.error("Yoco webhook rejected: bad or old signature");
    return new Response("Invalid signature", { status: 401 });
  }

  const event = JSON.parse(raw);
  const payment = event.payload ?? {};

  // 2. Event type and mode
  if (event.type !== "payment.succeeded" || payment.status !== "succeeded") return ok();
  if (payment.mode && payment.mode !== yocoMode()) {
    console.error(`Yoco webhook ignored: ${payment.mode} event, but the site uses ${yocoMode()} keys`);
    return ok();
  }

  // 3. Booking and amount
  const bookingId = payment.metadata?.bookingId ?? "";
  const { data: booking } = await db
    .from("bookings")
    .select("id, status, deposit_cents, summary, starts_at, client_name, client_phone")
    .eq("id", bookingId)
    .maybeSingle();
  if (!booking) {
    console.error("Yoco webhook rejected: unknown booking", bookingId);
    return ok();
  }
  const paidCents = Number(payment.amount);
  if (paidCents !== booking.deposit_cents) {
    console.error(`Yoco webhook rejected: amount ${paidCents}c ≠ deposit ${booking.deposit_cents}c`);
    return ok();
  }

  // Record each payment once (Yoco may retry).
  const { error: paymentError } = await db.from("payments").insert({
    booking_id: booking.id,
    provider: "yoco",
    provider_payment_id: payment.id ?? event.id ?? "",
    amount_cents: paidCents,
    status: "COMPLETE",
  });
  if (paymentError?.code === "23505") return ok(); // already handled
  if (paymentError) console.error("Payment insert failed", paymentError.message);

  // Confirm the booking (only from a waiting state).
  const { error: updateError } = await db
    .from("bookings")
    .update({ status: "confirmed", paid_cents: paidCents })
    .eq("id", booking.id)
    .in("status", ["pending_payment", "expired"]);
  if (updateError) console.error("Booking confirm failed", booking.id, updateError.message);

  const apiKey = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("EMAIL_FROM");
  const { data: settings } = await db.from("settings").select("owner_notification_email").eq("id", 1).single();
  if (apiKey && from && settings?.owner_notification_email) {
    const when = new Date(booking.starts_at).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" });
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [settings.owner_notification_email],
        subject: `Paid booking: ${booking.summary} — ${when}`,
        text: `${booking.client_name} (${booking.client_phone}) paid a R${centsToRand(paidCents)} deposit by card/Yoco for ${booking.summary} on ${when}.${updateError ? " NOTE: the booking could not be confirmed automatically (the slot may have been taken after the hold expired) — please check the dashboard." : ""}`,
      }),
    }).catch((error) => console.error("Owner email failed", error));
  }

  return ok();
});
