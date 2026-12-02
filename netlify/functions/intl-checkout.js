// International checkout: quote → pay → confirm, all priced on the server.
//
//   quote   — shipping options and totals for a basket and country
//   pay     — prices the order again, creates a Razorpay order for that exact
//             amount and stores the order as awaiting payment
//   confirm — verifies Razorpay's signature, checks the payment with Razorpay
//             itself, captures it if needed, marks the order paid and notifies
//
// The browser only ever sends product ids, quantities, country and method.

import crypto from "node:crypto";
import { priceOrder } from "../shared/intl-pricing.mjs";
import { store, findByRef, markPaid } from "../shared/intl-orders.mjs";

const H = { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json",
            "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "POST,OPTIONS" };
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: H });
const clean = (s, max = 120) => String(s ?? "").replace(/[<>]/g, "").trim().slice(0, max);

function rzpAuth() {
  const id = Netlify.env.get("RAZORPAY_KEY_ID"), sec = Netlify.env.get("RAZORPAY_KEY_SECRET");
  return id && sec ? { id, sec, auth: "Basic " + Buffer.from(id + ":" + sec).toString("base64") } : null;
}

export default async (req) => {
  if (req.method === "OPTIONS") return new Response("", { status: 204, headers: H });
  if (req.method !== "POST") return J({ ok: false, error: "POST only" }, 405);
  let body = {};
  try { body = JSON.parse((await req.text()) || "{}"); } catch (e) {}
  const action = body.action;

  if (action === "quote") {
    const p = priceOrder(body.lines, clean(body.country, 60), body.method);
    return J({ ok: true, goods: p.goods, grams: p.grams, options: p.options, error: p.error });
  }

  if (action === "pay") {
    const country = clean(body.country, 60);
    const p = priceOrder(body.lines, country, body.method);
    if (p.error) return J({ ok: false, error: p.error });
    if (!p.chosen) return J({ ok: false, error: "Choose a shipping method" });
    const c = body.customer || {};
    const customer = { name: clean(c.name), email: clean(c.email), phone: clean(c.phone, 30),
      address: clean(c.address, 300), city: clean(c.city), postcode: clean(c.postcode, 20), country };
    for (const f of ["name", "email", "address", "city"]) if (!customer[f]) return J({ ok: false, error: "Please fill in your " + f });
    if (customer.email.indexOf("@") < 1) return J({ ok: false, error: "That email doesn't look right" });

    const R = rzpAuth(); if (!R) return J({ ok: false, error: "Payments are not configured" }, 500);
    const s = store(); if (!s) return J({ ok: false, error: "Order storage unavailable, please try again" }, 500);

    const now = new Date();
    const ref = "INT-" + now.toISOString().slice(2, 10).replace(/-/g, "") + "-" + Math.random().toString(36).slice(2, 6).toUpperCase();
    const amountPaise = Math.round(p.total * 100);
    const r = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST", headers: { Authorization: R.auth, "Content-Type": "application/json" },
      body: JSON.stringify({ amount: amountPaise, currency: "INR", receipt: ref, payment_capture: 1,
        notes: { source: "intl-checkout", ref, country, shipping: p.chosen.id } }),
    });
    const o = await r.json().catch(() => ({}));
    if (!r.ok || !o.id) return J({ ok: false, error: (o.error && o.error.description) || "Could not start payment" }, 502);

    const rec = { ref, at: now.toISOString(), status: "awaiting_payment", kind: "checkout",
      customer, lines: p.lines, grams: p.grams, goods: p.goods, goodsTotal: p.goods, estGrams: p.grams,
      shipping: p.chosen, total: p.total, amountPaise, razorpayOrderId: o.id, note: clean(body.note, 400) };
    await s.set("req/" + now.getTime() + "-" + ref, JSON.stringify(rec));
    return J({ ok: true, ref, key: R.id, order_id: o.id, amount: amountPaise, total: p.total,
               name: customer.name, email: customer.email, phone: customer.phone });
  }

  if (action === "confirm") {
    const { ref, razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;
    const R = rzpAuth(); if (!R) return J({ ok: false, error: "Payments are not configured" }, 500);
    const hit = await findByRef(clean(ref, 40));
    if (!hit || !hit.rec || hit.rec.razorpayOrderId !== razorpay_order_id) return J({ ok: false, error: "Unknown order" });
    const expected = crypto.createHmac("sha256", R.sec).update(razorpay_order_id + "|" + razorpay_payment_id).digest("hex");
    if (expected !== razorpay_signature) return J({ ok: false, error: "Payment could not be verified" });
    // Ask Razorpay directly rather than trusting the page.
    const pr = await fetch("https://api.razorpay.com/v1/payments/" + encodeURIComponent(razorpay_payment_id), { headers: { Authorization: R.auth } });
    let pay = await pr.json().catch(() => ({}));
    if (pay.order_id !== razorpay_order_id) return J({ ok: false, error: "Payment does not match this order" });
    if (pay.status === "authorized") {
      const cr = await fetch("https://api.razorpay.com/v1/payments/" + pay.id + "/capture", {
        method: "POST", headers: { Authorization: R.auth, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: pay.amount, currency: pay.currency }) });
      if (cr.ok) pay = await cr.json();
    }
    if (pay.status !== "captured") return J({ ok: false, error: "Payment is " + pay.status + " — we'll check and email you" });
    const m = await markPaid(hit.rec.ref, pay, "checkout");
    return J({ ok: m.ok, ref: hit.rec.ref, error: m.error });
  }

  return J({ ok: false, error: "Unknown action" }, 400);
};

export const config = { path: "/.netlify/functions/intl-checkout" };
