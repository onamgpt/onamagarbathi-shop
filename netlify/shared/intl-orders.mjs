// Storage + notification for international orders, shared by the checkout
// function and the Razorpay webhook (which catches payments whose browser
// closed before the page could confirm them).

import { getStore } from "@netlify/blobs";

export const STORE = "intl-orders";
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function store() { try { return getStore(STORE); } catch (e) { return null; } }

export async function findByRef(ref) {
  const s = store(); if (!s || !ref) return null;
  const { blobs } = await s.list({ prefix: "req/" });
  const b = blobs.find((x) => x.key.endsWith("-" + ref));
  if (!b) return null;
  return { key: b.key, rec: await s.get(b.key, { type: "json" }) };
}

// Idempotent: a second confirmation (page + webhook) changes nothing and sends nothing.
export async function markPaid(ref, payment, via) {
  const s = store(); if (!s) return { ok: false, error: "store" };
  const hit = await findByRef(ref);
  if (!hit || !hit.rec) return { ok: false, error: "unknown order" };
  const rec = hit.rec;
  if (rec.status === "paid") return { ok: true, already: true, rec };
  if (payment.amount !== rec.amountPaise) return { ok: false, error: "amount mismatch" };
  rec.status = "paid";
  rec.paidAt = new Date().toISOString();
  rec.payment = { id: payment.id, method: payment.method, international: !!payment.international,
                  currency: payment.currency, via };
  await s.set(hit.key, JSON.stringify(rec));
  await notify(rec);
  return { ok: true, rec };
}

async function notify(rec) {
  const ship = rec.shipping || {};
  const rows = rec.lines.map((l) =>
    `<tr><td>${esc(l.name)}</td><td align="right">${l.qty}</td><td align="right">${l.grams * l.qty}g</td>` +
    `<td align="right">Rs.${l.value}</td></tr>`).join("");
  const html =
    `<h3>PAID international order ${esc(rec.ref)} — ${esc(rec.customer.country)}</h3>` +
    `<p><b>${esc(rec.customer.name)}</b><br>${esc(rec.customer.email)} ${rec.customer.phone ? "· " + esc(rec.customer.phone) : ""}<br>` +
    `${esc(rec.customer.address)}<br>${esc(rec.customer.city)} ${esc(rec.customer.postcode)}<br>${esc(rec.customer.country)}</p>` +
    `<table border="1" cellpadding="6" cellspacing="0"><tr><th align="left">Item</th><th>Qty</th><th>Weight</th><th>Value</th></tr>${rows}` +
    `<tr><td colspan="3">Incense</td><td align="right">Rs.${rec.goods}</td></tr>` +
    `<tr><td colspan="3">Shipping — <b>${esc(ship.label)}</b> (packed ~${ship.packedGrams}g; tariff Rs.${ship.base} + GST + 5%)</td><td align="right">Rs.${ship.total}</td></tr>` +
    `<tr><td colspan="3"><b>Paid</b></td><td align="right"><b>Rs.${rec.total}</b></td></tr></table>` +
    (rec.note ? `<p><b>Note:</b> ${esc(rec.note)}</p>` : "") +
    `<p>Razorpay payment ${esc(rec.payment.id)}. Pack, book <b>${esc(ship.label)}</b>, and send the tracking number to the customer.</p>`;
  const KEY = Netlify.env.get("RESEND_API_KEY"), FROM = Netlify.env.get("MAIL_FROM"), TO = Netlify.env.get("MAIL_TO");
  if (KEY && FROM && TO) {
    try {
      await fetch("https://api.resend.com/emails", {
        method: "POST", headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ from: FROM, to: String(TO).split(",").map((x) => x.trim()).filter(Boolean),
          subject: "PAID international order " + rec.ref + " — " + rec.customer.country + " — Rs." + rec.total + " — " + ship.label,
          html }),
      });
    } catch (e) {}
  }
  const BOT = Netlify.env.get("TELEGRAM_BOT_TOKEN"), CHAT = Netlify.env.get("TELEGRAM_CHAT_ID");
  if (BOT && CHAT) {
    try {
      await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: CHAT, text: `🌍 PAID international order ${rec.ref}: ${rec.customer.name}, ${rec.customer.country} — Rs.${rec.total} (${ship.label}, ~${(ship.packedGrams / 1000).toFixed(1)} kg)` }),
      });
    } catch (e) {}
  }
}
