import db from "../firebaseAdmin.js";
import { sendWhatsappTemplate } from "./sendWhatsapp.js";
import { tagShopifyOrder } from "./updateShopify.js";
import { claimEvent } from "../lib/once.js";
import { normalizeE164 } from "../lib/phone.js";
import { alertTeam } from "../lib/telegram.js";

export default async function handler(req, res) {
    if (req.method !== "POST") return res.status(405).send("Method not allowed");

    // Extract data from request immediately
    const order = req.body;
    const customer = order.customer || {};

    // Extract customer name
    const firstName =
        customer.first_name ||
        order.billing_address?.first_name ||
        order.shipping_address?.first_name ||
        "Customer";

    const lastName =
        customer.last_name ||
        order.billing_address?.last_name ||
        order.shipping_address?.last_name ||
        "";

    const fullName = `${firstName} ${lastName}`.trim();

    // Extract phone
    const phone =
        customer.phone ||
        customer.default_address?.phone ||
        order.phone ||
        order.billing_address?.phone ||
        order.shipping_address?.phone ||
        null;

    if (!phone) {
        console.warn("⚠️ No phone number found for order", order.id);
        return res.status(200).send("OK"); // Still return 200 to prevent Shopify retries
    }

    // Extract order data
    const orderNumber = order.order_number;
    const orderId = order.id;

    // Build address string
    const addrSrc = order.shipping_address || order.billing_address || {};
    const addressParts = [
        addrSrc.address1,
        addrSrc.address2,
        addrSrc.city,
        addrSrc.province || addrSrc.region,
        addrSrc.zip || addrSrc.postal_code,
        addrSrc.country
    ].filter(Boolean);
    const address = addressParts.join(", ");

    const price = String(order.current_total_price || order.total_price || "");

    // ✅ Respond to Shopify IMMEDIATELY to prevent timeout
    res.status(200).send("OK");

    // 🔄 Process everything else in the background (after response sent)
    processOrder({
        orderId,
        orderNumber,
        phone,
        firstName,
        fullName,
        address,
        price
    }).catch(err => {
        console.error("❌ Background processing error:", err);
        return alertTeam(`❌ Order #${orderNumber}: the bot could not send the confirmation (${err.message}). Please message the customer by hand.`);
    });
}

// WhatsApp is busy or unreachable, and the message was not accepted: safe to try again.
function canRetry(err) {
    const status = err.response?.status;
    return status === 429 || status >= 500 || ["ENOTFOUND", "ECONNREFUSED", "EAI_AGAIN"].includes(err.code);
}

const RETRY_WAITS = [5e3, 30e3, 120e3];

export async function withRetry(send, waits = RETRY_WAITS) {
    for (let i = 0; ; i++) {
        try {
            return await send();
        } catch (err) {
            if (i >= waits.length || !canRetry(err)) throw err;
            console.warn(`⚠️ WhatsApp send failed, trying again in ${waits[i] / 1000}s:`, err.message);
            await new Promise((r) => setTimeout(r, waits[i]));
        }
    }
}

// Background processing function
export async function processOrder({ orderId, orderNumber, phone, firstName, fullName, address, price }, waits = RETRY_WAITS) {
    const COL = process.env.CONFIRMATIONS_COLLECTION || "confirmations";
    const phone_e164 = normalizeE164(phone);
    if (!phone_e164) throw new Error("the phone number is not valid");

    // Orders saved before "webhookEvents" existed
    const existing = await db.collection(COL)
        .where("order_id", "==", orderId)
        .limit(1)
        .get();

    // Two copies of the same Shopify event can arrive together. Only one gets through.
    const claim = existing.empty ? await claimEvent(`shopify_order_${orderId}`) : null;
    if (claim?.state !== "new") {
        console.log(`⚠️ Order ${orderId} already processed, skipping`);
        return;
    }

    const ref = await db.collection(COL).add({
        phone_e164,
        order_id: orderId,
        order_number: orderNumber,
        status: "pending",
        confirmation_sent_at: new Date(),
        name: fullName,
        address: address || "N/A",
        price: price || "0",
        direction: "outbound",
        message_status: "pending",
        status_updated_at: new Date(),
    });
    await claim.finish();

    if (process.env.MODE !== "production" && phone !== process.env.TEST_PHONE) {
        console.log("DEV MODE: Skipped sending WhatsApp to", phone);
        return;
    }

    // WhatsApp refuses a template with an empty variable
    const variables = {
        orderid: String(orderNumber),
        name: firstName,
        address: address || "N/A",
        price: price || "0",
    };

    // Tag first. Tagging after the send can land on top of a customer who confirms fast,
    // which leaves the order tagged both pending and confirmed.
    await tagShopifyOrder(orderId, "⚠ Confirmation Pending");

    let result;
    try {
        result = await withRetry(() => sendWhatsappTemplate(phone_e164, "order_confirmation", variables), waits);
    } catch (err) {
        const reason = err.response?.data?.error;
        await ref.update({
            message_status: "failed",
            status_updated_at: new Date(),
            error_code: reason?.code ?? null,
            error_title: reason?.message || err.message,
        }).catch((e) => console.warn("⚠️ Failed to save the send error:", e.message));
        throw new Error(reason?.message || err.message);
    }
    console.log(`✅ Sent WhatsApp confirmation for order #${orderNumber}`);
    const messageId = result?.messages?.[0]?.id;
    if (messageId) {
        await ref.update({ message_id: messageId, message_status: "sent" })
            .catch((e) => console.warn("⚠️ Failed to save message_id:", e.message));
    }
}
