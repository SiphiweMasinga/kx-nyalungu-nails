// Paystack webhook handler. Paystack calls this after a payment. We confirm the booking only when
// all checks pass: 1. the signature is valid, 2. it's a charge.success event, 3. Paystack's verify
// API confirms the payment succeeded in ZAR, 4. the booking exists and the amount matches its deposit.
// Docs: https://paystack.com/docs/payments/webhooks/
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { centsToRand } from "../_shared/payfast.ts";
import { verifyTransaction, verifyWebhook } from "../_shared/paystack.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

// Paystack retries anything that isn't 200, so checks that will never pass still answer 200.
const ok = () => new Response("OK", { status: 200 });

Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const raw = await request.text();

  // 1. Signature
  if (!(await verifyWebhook(request.headers, raw))) {
    console.error("Paystack webhook rejected: bad signature");
    return new Response("Invalid signature", { status: 401 });
  }

  const event = JSON.parse(raw);
  // 2. Only successful charges matter.
  if (event.event !== "charge.success") return ok();
  const reference = String(event.data?.reference ?? "");

  // 3. Double-check with Paystack itself.
  const payment = await verifyTransaction(reference);
  if (!payment || payment.status !== "success" || payment.currency !== "ZAR") {
    console.error("Paystack webhook rejected: verify failed", reference);
    return new Response("Verify failed", { status: 500 }); // let Paystack retry later
  }

  // 4. Booking and amount
  const bookingId = payment.metadata?.booking_id ?? reference;
  const { data: booking } = await db
    .from("bookings")
    .select("id, status, deposit_cents, summary, starts_at, client_name, client_phone")
    .eq("id", bookingId)
    .maybeSingle();
  if (!booking) {
    console.error("Paystack webhook rejected: unknown booking", bookingId);
    return ok();
  }
  const paidCents = Number(payment.amount);
  if (paidCents !== booking.deposit_cents) {
    console.error(`Paystack webhook rejected: amount ${paidCents}c ≠ deposit ${booking.deposit_cents}c`);
    return ok();
  }

  // Record each payment once (Paystack may retry).
  const { error: paymentError } = await db.from("payments").insert({
    booking_id: booking.id,
    provider: "paystack",
    provider_payment_id: String(payment.id ?? reference),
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
        text: `${booking.client_name} (${booking.client_phone}) paid a R${centsToRand(paidCents)} deposit via Paystack for ${booking.summary} on ${when}.${updateError ? " NOTE: the booking could not be confirmed automatically (the slot may have been taken after the hold expired) — please check the dashboard." : ""}`,
      }),
    }).catch((error) => console.error("Owner email failed", error));
  }

  return ok();
});
