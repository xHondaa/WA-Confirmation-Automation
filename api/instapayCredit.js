// InstaPay auto confirm.
// An iPhone Shortcut posts the text of each "money received" bank SMS (or InstaPay notification) here.
// We read the amount, payer name and reference, find the open InstaPay order it pays for, and:
//   - one clear match: tag the order "💸 InstaPay Paid", message the customer, ping Telegram
//   - anything unclear: ping Telegram so a person decides
//
// POST /api/instapayCredit
//   header x-instapay-secret: <INSTAPAY_WEBHOOK_SECRET>
//   body { "text": "<the SMS or notification text>" }
//
// Env: INSTAPAY_WEBHOOK_SECRET (required), INSTAPAY_MARK_PAID ("true" to also mark the order paid in Shopify),
//      INSTAPAY_LOOKBACK_HOURS (default 72), plus the existing SHOPIFY_*, WHATSAPP_*, TELEGRAM_* vars.
import axios from "axios";
import crypto from "node:crypto";
import db from "../firebaseAdmin.js";
import { tagShopifyOrder } from "./updateShopify.js";
import { parseCredit, pickOrder } from "../lib/instapayMatch.js";

const PAID_TAG = "💸 InstaPay Paid";
const CREDITS = "instapayCredits";
const SCREENSHOT_HOURS = 24;

function secretOk(given) {
    const want = process.env.INSTAPAY_WEBHOOK_SECRET || "";
    if (!want || !given) return false;
    const a = Buffer.from(String(given)), b = Buffer.from(want);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function phoneDigits(raw) {
    if (!raw) return null;
    let s = String(raw).replace(/[^\d]/g, "");
    if (s.startsWith("0")) s = "20" + s.slice(1);
    if (!s.startsWith("20")) s = "20" + s;
    return s;
}

function shopify() {
    return {
        base: `https://${process.env.SHOPIFY_STORE}.myshopify.com/admin/api/2024-07`,
        headers: { "X-Shopify-Access-Token": process.env.SHOPIFY_API_KEY },
    };
}

// Open, unpaid InstaPay orders from the last few days that are not already marked paid
async function openInstapayOrders() {
    const { base, headers } = shopify();
    const hours = Number(process.env.INSTAPAY_LOOKBACK_HOURS || 72);
    const since = new Date(Date.now() - hours * 3600e3).toISOString();
    const fields = "id,order_number,name,total_price,current_total_price,payment_gateway_names,tags,customer,billing_address,shipping_address,phone,created_at";
    const res = await axios.get(`${base}/orders.json`, {
        headers,
        params: { status: "open", financial_status: "pending", created_at_min: since, limit: 250, fields },
    });
    return (res.data?.orders || []).filter(o =>
        (o.payment_gateway_names || []).some(g => /insta\s*pay/i.test(g)) &&
        !(o.tags || "").split(",").map(t => t.trim()).includes(PAID_TAG)
    );
}

function customerName(o) {
    const c = o.customer || {}, b = o.billing_address || {}, s = o.shipping_address || {};
    return [c.first_name || b.first_name || s.first_name, c.last_name || b.last_name || s.last_name].filter(Boolean).join(" ");
}

function customerPhone(o) {
    const c = o.customer || {};
    return phoneDigits(c.phone || c.default_address?.phone || o.phone || o.billing_address?.phone || o.shipping_address?.phone);
}

// Did this customer send a photo on WhatsApp recently? (the payment screenshot)
async function sentScreenshot(digits) {
    if (!digits) return false;
    try {
        const snap = await db.collection("whatsappMessages").where("customer", "==", digits).limit(100).get();
        const since = Date.now() - SCREENSHOT_HOURS * 3600e3;
        return snap.docs.some(d => {
            const m = d.data();
            return m.direction === "inbound" && (m.message_type === "image" || m.message_type === "document") &&
                Date.parse(m.timestamp) >= since;
        });
    } catch (e) {
        console.warn("⚠️ InstaPay: screenshot lookup failed:", e.message);
        return false;
    }
}

async function telegram(text) {
    const token = process.env.TELEGRAM_BOT_TOKEN, ids = (process.env.TELEGRAM_CHAT_ID || "").split(",").map(s => s.trim()).filter(Boolean);
    if (!token || !ids.length) return;
    await Promise.all(ids.map(chat_id => fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id, text: `${text}\n\nDashboard: https://lazybut-wa-dashboard.vercel.app/dashboard` }),
    }).catch(e => console.warn("⚠️ Telegram failed:", e.message))));
}

// Free text only reaches the customer inside WhatsApp's 24h window (true when they just sent the screenshot).
async function messageCustomer(digits, orderNumber, body) {
    try {
        const res = await axios.post(
            `https://graph.facebook.com/v23.0/${process.env.WHATSAPP_PHONE_ID}/messages`,
            { messaging_product: "whatsapp", to: digits, type: "text", text: { body } },
            { headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, "Content-Type": "application/json" } }
        );
        await db.collection("whatsappMessages").add({
            customer: digits, message_type: "text", text: body, direction: "outbound",
            order_number: orderNumber ?? null, message_id: res.data?.messages?.[0]?.id || null,
            status: "sent", status_updated_at: new Date().toISOString(), timestamp: new Date().toISOString(),
        });
        return true;
    } catch (e) {
        console.warn("⚠️ InstaPay: customer message failed:", e.response?.data?.error?.message || e.message);
        return false;
    }
}

async function markPaid(orderId) {
    if (String(process.env.INSTAPAY_MARK_PAID || "").toLowerCase() !== "true") return null;
    const { base, headers } = shopify();
    try {
        const res = await axios.post(`${base}/graphql.json`, {
            query: "mutation($input: OrderMarkAsPaidInput!){ orderMarkAsPaid(input:$input){ userErrors{ message } } }",
            variables: { input: { id: `gid://shopify/Order/${orderId}` } },
        }, { headers });
        const errs = res.data?.data?.orderMarkAsPaid?.userErrors || [];
        return errs.length ? errs.map(e => e.message).join("; ") : true;
    } catch (e) {
        return e.response?.data?.errors?.[0]?.message || e.message;
    }
}

function creditId(credit, text) {
    if (credit.reference) return `${credit.source}_${credit.reference}`;
    // No reference (InstaPay notification): same text within the same 10 minutes counts as one payment
    const bucket = Math.floor(Date.now() / 600e3);
    return `${credit.source}_${crypto.createHash("sha1").update(`${text}|${bucket}`).digest("hex").slice(0, 16)}`;
}

export default async function instapayCredit(req, res) {
    if (!secretOk(req.get("x-instapay-secret") || req.body?.secret)) return res.status(401).json({ ok: false, error: "unauthorized" });

    const text = String(req.body?.text || "").slice(0, 2000);
    const credit = parseCredit(text);
    if (!credit) return res.status(200).json({ ok: true, result: "ignored", note: "Not an incoming transfer" });

    // Each payment is handled once, even if the Shortcut fires twice
    const ref = db.collection(CREDITS).doc(creditId(credit, text));
    try {
        await ref.create({ ...credit, text, received_at: new Date(), status: "processing" });
    } catch (e) {
        if (e.code === 6) return res.status(200).json({ ok: true, result: "duplicate" }); // ALREADY_EXISTS
        console.error("❌ InstaPay: could not save credit:", e.message);
        await telegram(`💸 InstaPay received: ${credit.amount} EGP. Auto confirm could not start (${e.message}). Please check by hand.`);
        return res.status(500).json({ ok: false, error: "failed" });
    }

    const who = credit.name || credit.handle || "unknown sender";
    try {
        const orders = await openInstapayOrders();
        const candidates = await Promise.all(orders.map(async o => {
            const digits = customerPhone(o);
            return {
                id: o.id, number: o.order_number, name: customerName(o), digits,
                total: o.current_total_price || o.total_price, sentScreenshot: await sentScreenshot(digits),
            };
        }));
        const pick = pickOrder(credit, candidates);
        const summary = pick.scored.map(c => `#${c.number} ${c.name} (screenshot: ${c.sentScreenshot ? "yes" : "no"}, name: ${Math.round(c.nameMatch * 100)}%)`);

        if (pick.decision !== "confirm") {
            const why = { no_order_with_amount: "No open InstaPay order has this amount.", no_signal: "An order has this amount, but no screenshot or name match.", tie: "More than one order fits equally." }[pick.reason];
            await ref.update({ status: "needs_review", reason: pick.reason, candidates: summary });
            await telegram(`💸 InstaPay received: ${credit.amount} EGP from ${who}\n⚠️ Needs you. ${why}${summary.length ? "\n" + summary.join("\n") : ""}`);
            return res.status(200).json({ ok: true, result: "needs_review", reason: pick.reason });
        }

        const o = pick.order;
        await tagShopifyOrder(o.id, PAID_TAG);
        const paid = await markPaid(o.id);
        const first = (o.name || "").split(" ")[0] || "there";
        const sent = o.digits ? await messageCustomer(o.digits, o.number,
            `Hi ${first}, we received your InstaPay payment of ${credit.amount} EGP for order #${o.number}. Your payment is confirmed. Thank you!`) : false;

        await ref.update({ status: "confirmed", order_id: String(o.id), order_number: o.number, reason: pick.reason, customer_messaged: sent, marked_paid: paid });
        await telegram([
            `💸 InstaPay received: ${credit.amount} EGP from ${who}`,
            `✅ Matched order #${o.number} (${o.name}) by ${pick.reason}. Tagged "${PAID_TAG}".`,
            paid === null ? null : paid === true ? "Marked paid in Shopify." : `⚠️ Could not mark paid: ${paid}`,
            sent ? "Customer got a WhatsApp message." : "⚠️ Could not message the customer (outside WhatsApp's 24h window?). Please message them.",
        ].filter(Boolean).join("\n"));
        return res.status(200).json({ ok: true, result: "confirmed", order: o.number });
    } catch (e) {
        console.error("❌ InstaPay credit failed:", e.response?.data || e.message);
        await ref.update({ status: "error", error: e.message }).catch(() => {});
        await telegram(`💸 InstaPay received: ${credit.amount} EGP from ${who}\n❌ Auto confirm failed (${e.message}). Please check by hand.`);
        return res.status(500).json({ ok: false, error: "failed" });
    }
}
