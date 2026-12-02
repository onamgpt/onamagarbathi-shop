// Razorpay webhook handler - receives server-to-server notifications when
// a Payment Link is paid, completely independent of whether the customer's
// browser/WhatsApp session is still open. This is what gives "full coverage"
// for GST logging on the WhatsApp/proforma checkout path, matching what the
// main on-site checkout already gets via the synchronous Razorpay handler.
//
// SECURITY: every request is verified against RAZORPAY_WEBHOOK_SECRET using
// HMAC-SHA256, per Razorpay's documented signature scheme. Requests with a
// missing or invalid signature are rejected outright - this prevents anyone
// from POSTing fake "payment successful" events to this public endpoint.

import { markPaid } from "../shared/intl-orders.mjs";
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

export default async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const WEBHOOK_SECRET = Netlify.env.get("RAZORPAY_WEBHOOK_SECRET");
  if (!WEBHOOK_SECRET) {
    // Fail closed - never process unverifiable webhooks.
    return new Response("Webhook secret not configured", { status: 500 });
  }

  const KEY_ID = Netlify.env.get("RAZORPAY_KEY_ID");
  const KEY_SECRET = Netlify.env.get("RAZORPAY_KEY_SECRET");

  // IMPORTANT: signature must be verified against the RAW request body,
  // exactly as Razorpay sent it - parsing to JSON first and re-serializing
  // would change whitespace/key order and break the signature check.
  const rawBody = await req.text();
  const signature = req.headers.get("x-razorpay-signature");

  if (!signature) {
    return new Response("Missing signature", { status: 400 });
  }

  const expectedSignature = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");

  // Constant-time comparison to avoid timing attacks.
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expectedSignature);
  const validSignature = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);

  if (!validSignature) {
    return new Response("Invalid signature", { status: 401 });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch (e) {
    return new Response("Invalid JSON", { status: 400 });
  }

  // Root-cause fix for the pay_TRb7zoThBD1wNx incident: the dashboard's
  // Automatic Capture setting only ever applies to payments created through
  // the Orders API. Payment Links do not go through that path, and neither
  // does any other collection method on this account - a printed static QR
  // code included. Any of those can authorize and then sit uncaptured for
  // days before Razorpay auto-refunds it, exactly as happened here.
  //
  // Rather than fix each payment method's integration separately - which
  // would leave every method we haven't touched yet exposed to the same
  // failure - this captures every authorized payment the moment it exists,
  // account-wide, regardless of which product created it. This is Razorpay's
  // own documented pattern for this exact situation: "Capturing payments for
  // which you did not receive a response on the client-side is perhaps the
  // most important use case for the payment.authorized event."
  if (event.event === "payment.authorized") {
    const payment = event.payload.payment.entity;

    const eventId = req.headers.get("x-razorpay-event-id");
    const dedupeStore = getStore("processed-webhook-events");
    if (eventId) {
      const already = await dedupeStore.get(eventId);
      if (already) return new Response("Already processed", { status: 200 });
    }

    if (!KEY_ID || !KEY_SECRET) {
      return new Response("Razorpay keys not configured - cannot capture", { status: 500 });
    }

    // International checkout orders are auto-captured by their Razorpay order.
    // Here we only make sure a payment whose browser closed early still gets
    // marked paid and notified. markPaid is idempotent with the page's confirm.
    if (payment.notes && payment.notes.source === "intl-checkout" && payment.notes.ref) {
      try {
        const auth = Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString("base64");
        let p = payment;
        for (let i = 0; i < 3 && p.status === "authorized"; i++) {
          const cr = await fetch(`https://api.razorpay.com/v1/payments/${payment.id}/capture`, {
            method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Basic " + auth },
            body: JSON.stringify({ amount: payment.amount, currency: payment.currency }) });
          if (cr.ok) { p = await cr.json(); break; }
          await new Promise((r) => setTimeout(r, 1500));
          const gr = await fetch(`https://api.razorpay.com/v1/payments/${payment.id}`, { headers: { "Authorization": "Basic " + auth } });
          if (gr.ok) p = await gr.json();
        }
        if (p.status === "captured") await markPaid(payment.notes.ref, p, "webhook");
        if (eventId) await dedupeStore.set(eventId, "1");
        return new Response(JSON.stringify({ intl: true, status: p.status }), { status: 200, headers: { "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
      }
    }

    try {
      const auth = Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString("base64");
      const captureRes = await fetch(`https://api.razorpay.com/v1/payments/${payment.id}/capture`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Basic " + auth },
        body: JSON.stringify({ amount: payment.amount, currency: payment.currency })
      });
      const captureData = await captureRes.json();
      const captured = captureRes.ok && captureData.status === "captured";

      if (eventId) await dedupeStore.set(eventId, "1");

      const BOT_TOKEN = Netlify.env.get("TELEGRAM_BOT_TOKEN");
      const CHAT_ID = Netlify.env.get("TELEGRAM_CHAT_ID");
      if (BOT_TOKEN && CHAT_ID) {
        const amt = (payment.amount / 100).toFixed(2);
        const msg = captured
          ? `\u2705 Auto-captured Rs.${amt} (${payment.id}) - was sitting authorized, now safely captured.`
          : `\u26a0\ufe0f Capture attempt FAILED for ${payment.id}, Rs.${amt}: ${captureData.error ? captureData.error.description : "unknown error"}. This one may still expire and refund - check the Razorpay dashboard.`;
        fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: CHAT_ID, text: msg })
        }).catch(() => {});
      }

      return new Response(JSON.stringify({ captured, payment_id: payment.id }), { status: 200, headers: { "Content-Type": "application/json" } });
    } catch (e) {
      // Non-2xx so Razorpay retries this webhook per its own backoff -
      // a transient failure here should get another attempt, not silence.
      return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
  }

  // Only act on a fully-paid Payment Link beyond this point. partially_paid
  // is intentionally ignored here since GST logging for a partial payment
  // needs separate handling and that flow isn't enabled on this site's
  // payment links (accept_partial is not set, so this should not normally occur).
  if (event.event !== "payment_link.paid") {
    return new Response("Event ignored", { status: 200 });
  }

  // De-duplication: Razorpay may send the same event more than once.
  // Use the dedicated event-id store, keyed by x-razorpay-event-id, and
  // skip processing if we've already handled this exact event.
  const eventId = req.headers.get("x-razorpay-event-id");
  const dedupeStore = getStore("processed-webhook-events");
  if (eventId) {
    const alreadyProcessed = await dedupeStore.get(eventId);
    if (alreadyProcessed) {
      return new Response("Already processed", { status: 200 });
    }
  }

  try {
    const paymentLink = event.payload.payment_link.entity;
    const payment = event.payload.payment.entity;
    const referenceId = paymentLink.reference_id;
    const paymentId = payment.id;
    const amountPaid = paymentLink.amount_paid / 100; // paise -> rupees

    // Retrieve the original cart/GST/customer data stored when the link
    // was created. If this lookup fails (e.g. very old link, or storage
    // hiccup at creation time), we still log a best-effort single-line entry
    // rather than silently dropping the order from GST records entirely.
    const orderStore = getStore("payment-link-orders");
    const storedOrder = await orderStore.get(referenceId, { type: "json" });

    let lineItems;
    let customerDetails;

    if (storedOrder && storedOrder.lineItems && storedOrder.lineItems.length > 0) {
      lineItems = storedOrder.lineItems;
      customerDetails = storedOrder;
    } else {
      // Fallback: reconstruct a single generic GST line item from the
      // webhook's own amount, assuming the standard 5% rate used across
      // this catalog, so the order is never silently missing from GST logs
      // even if the original cart detail could not be retrieved.
      const gstRate = 5;
      const taxableValue = amountPaid / (1 + gstRate / 100);
      const gstAmount = amountPaid - taxableValue;
      lineItems = [{
        name: paymentLink.description || "WhatsApp order (detail unavailable)",
        hsn: "33074100",
        qty: 1,
        mrpPerUnit: amountPaid,
        lineTotal: Math.round(amountPaid * 100) / 100,
        taxableValue: Math.round(taxableValue * 100) / 100,
        gstRate: gstRate,
        gstAmount: Math.round(gstAmount * 100) / 100
      }];
      customerDetails = {
        customerName: paymentLink.customer ? paymentLink.customer.name : "",
        customerPhone: paymentLink.customer ? (paymentLink.customer.contact || "").replace(/^\+91/, "") : "",
        customerAddress: "", customerCity: "", customerPin: "", customerState: "", customerGstin: ""
      };
    }

    // Route through order-log rather than hitting Apps Script directly.
    // Both call Apps Script exactly once, so the invoice number is unaffected
    // - but order-log also mirrors the order into the Supabase `orders` and
    // `order_lines` tables, which is what the tracker's Orders screen reads.
    // Posting straight to Apps Script (and discarding the reply) is why
    // WhatsApp payment-link orders got an invoice and an email but never
    // appeared in Orders at all.
    const ORDER_LOG_SCRIPT_URL = Netlify.env.get("ORDER_LOG_SCRIPT_URL");
    const SITE_URL_FOR_LOG = Netlify.env.get("URL");
    let orderLogNote = "";
    if (SITE_URL_FOR_LOG || ORDER_LOG_SCRIPT_URL) {
      const totalTaxable = lineItems.reduce((s, i) => s + i.taxableValue, 0);
      const totalGst = lineItems.reduce((s, i) => s + i.gstAmount, 0);
      const logPayload = {
        orderId: referenceId,
        paymentId: paymentId,
        date: new Date().toISOString(),
        customerName: customerDetails.customerName || "",
        customerPhone: customerDetails.customerPhone || "",
        customerAddress: customerDetails.customerAddress || "",
        customerCity: customerDetails.customerCity || "",
        customerPin: customerDetails.customerPin || "",
        customerState: customerDetails.customerState || "",
        customerGstin: customerDetails.customerGstin || "",
        items: lineItems,
        totalTaxableValue: Math.round(totalTaxable * 100) / 100,
        totalGst: Math.round(totalGst * 100) / 100,
        grandTotal: amountPaid
      };

      try {
        if (SITE_URL_FOR_LOG) {
          const lr = await fetch(SITE_URL_FOR_LOG + "/.netlify/functions/order-log", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(logPayload)
          });
          const lj = await lr.json().catch(() => ({}));
          if (lj && lj.invoiceNo) {
            orderLogNote = "\n\u2713 Logged as " + lj.invoiceNo +
              (lj.supabaseStatus && lj.supabaseStatus !== "ok"
                ? " (Orders screen: " + lj.supabaseStatus + ")" : " and visible in Orders");
          } else {
            orderLogNote = "\n\n\u26a0\ufe0f Order log returned no invoice number - this order may be missing from Orders.";
          }
        } else if (ORDER_LOG_SCRIPT_URL) {
          // No site URL to reach our own function: fall back to the old direct
          // path so GST logging still happens, but say so - the Orders screen
          // will not see this one.
          await fetch(ORDER_LOG_SCRIPT_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(logPayload)
          });
          orderLogNote = "\n\n\u26a0\ufe0f Logged to GST only - site URL unavailable, so it is not in Orders.";
        }
      } catch (e) {
        orderLogNote = "\n\n\u26a0\ufe0f Order logging failed: " + String((e && e.message) || e);
      }
    }

    // Mark this event as processed (24h is more than enough given Razorpay's
    // documented retry window for failed webhook deliveries).
    if (eventId) {
      await dedupeStore.set(eventId, "1");
    }

    // Send the customer their WhatsApp confirmation. wa-order-confirm holds
    // the approved utility template, so call it rather than duplicating the
    // Graph API request here. Never allowed to fail the webhook ack — but the
    // outcome is reported in the Telegram message below, because a silently
    // unsent receipt is exactly the failure that went unnoticed before.
    let waNote = "";
    const SITE_URL = Netlify.env.get("URL");
    const custPhone = customerDetails.customerPhone || "";
    if (!custPhone) {
      waNote = "\n\n\u26a0\ufe0f WhatsApp confirmation skipped: no customer phone on this order.";
    } else if (!SITE_URL) {
      waNote = "\n\n\u26a0\ufe0f WhatsApp confirmation skipped: site URL unavailable.";
    } else {
      try {
        const waRes = await fetch(SITE_URL + "/.netlify/functions/wa-order-confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            customer: { phone: custPhone, name: customerDetails.customerName || "" },
            orderNo: referenceId,
            total: amountPaid
          })
        });
        const waJson = await waRes.json().catch(() => ({}));
        if (!waJson.ok) {
          waNote = "\n\n\u26a0\ufe0f WhatsApp confirmation failed: " +
            (waJson.reason ||
             (waJson.result && waJson.result.error && waJson.result.error.message) ||
             "unknown");
        } else {
          waNote = "\n\u2713 WhatsApp confirmation sent to customer";
        }
      } catch (e) {
        waNote = "\n\n\u26a0\ufe0f WhatsApp confirmation failed: " + String((e && e.message) || e);
      }
    }

    // Meta Conversions API. Payment-link orders are paid on razorpay.com,
    // often hours later and frequently on another device, so the browser pixel
    // on our own site never sees them - this path is the only place that
    // reliably knows the money arrived. Sent server-side, so ad-blockers and
    // iOS privacy settings cannot drop it either.
    //
    // Customer phone is hashed (SHA-256, normalised to digits with country
    // code) because Meta requires it and because sending a raw phone number to
    // an ad platform would be indefensible regardless of what they require.
    let capiNote = "";
    const CAPI_TOKEN = Netlify.env.get("META_CAPI_TOKEN");
    const PIXEL_ID = Netlify.env.get("META_PIXEL_ID");
    if (CAPI_TOKEN && PIXEL_ID) {
      try {
        const digits = String(customerDetails.customerPhone || "").replace(/\D/g, "");
        const e164 = digits ? (digits.length === 10 ? "91" + digits : digits) : "";
        let phoneHash = null;
        if (e164) {
          const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(e164));
          phoneHash = Array.from(new Uint8Array(buf))
            .map((b) => b.toString(16).padStart(2, "0")).join("");
        }
        const capiRes = await fetch(
          "https://graph.facebook.com/v21.0/" + PIXEL_ID + "/events?access_token=" +
          encodeURIComponent(CAPI_TOKEN),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              data: [{
                event_name: "Purchase",
                event_time: Math.floor(Date.now() / 1000),
                // Same id the browser pixel would use, so if a customer does
                // return to the site Meta deduplicates instead of double-counting.
                event_id: referenceId,
                action_source: "website",
                event_source_url: "https://onamagarbathi.com/",
                user_data: phoneHash ? { ph: [phoneHash] } : {},
                custom_data: {
                  currency: "INR",
                  value: Number(amountPaid) || 0,
                  order_id: referenceId
                }
              }]
            })
          }
        );
        const capiJson = await capiRes.json().catch(() => ({}));
        if (capiJson && capiJson.events_received) {
          capiNote = "\n\u2713 Purchase sent to Meta";
        } else {
          capiNote = "\n\n\u26a0\ufe0f Meta Purchase failed: " +
            ((capiJson && capiJson.error && capiJson.error.message) || "unknown");
        }
      } catch (e) {
        capiNote = "\n\n\u26a0\ufe0f Meta Purchase failed: " + String((e && e.message) || e);
      }
    }

    // Best-effort Telegram notification so payment confirmations from this
    // path are visible the same way other tracker/order events already are.
    const BOT_TOKEN = Netlify.env.get("TELEGRAM_BOT_TOKEN");
    const CHAT_ID = Netlify.env.get("TELEGRAM_CHAT_ID");
    if (BOT_TOKEN && CHAT_ID) {
      const msg = `\u2705 WhatsApp order PAID\n\nRef: ${referenceId}\nPayment ID: ${paymentId}\nAmount: Rs.${amountPaid}\nCustomer: ${customerDetails.customerName || "N/A"}${orderLogNote}${waNote}${capiNote}`;
      fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: CHAT_ID, text: msg })
      }).catch(() => {});
    }

    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "Content-Type": "application/json" } });

  } catch (e) {
    // Razorpay retries on non-2xx responses, so a genuine processing error
    // here will be retried automatically per Razorpay's exponential backoff.
    return new Response(JSON.stringify({ error: e.message }), { status: 500 });
  }
};

export const config = {
  path: "/.netlify/functions/razorpay-webhook"
};
