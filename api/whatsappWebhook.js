import db, { storage } from "../firebaseAdmin.js"; // ✅ Admin SDK
import axios from "axios";
import { updateShopifyOrderTag } from "./updateShopify.js";
import { sendWhatsappTemplate } from "./sendWhatsapp.js";
import { claimEvent } from "../lib/once.js";
import { alertTeam } from "../lib/telegram.js";

// WhatsApp Graph API base
const WHATSAPP_API_URL = `https://graph.facebook.com/v23.0/${process.env.WHATSAPP_PHONE_ID}/messages`;

// Media types that WhatsApp can send
const MEDIA_TYPES = ['image', 'audio', 'video', 'document', 'sticker'];

// Status hierarchy: only allow upgrades, never downgrades
const STATUS_RANK = { pending: 0, sent: 1, delivered: 2, read: 3, failed: -1 };

function shouldUpdateStatus(currentStatus, newStatus) {
    if (newStatus === "failed") return true;
    const current = STATUS_RANK[currentStatus] ?? -1;
    const next = STATUS_RANK[newStatus] ?? -1;
    return next > current;
}

// Download media from WhatsApp and upload to Firebase Storage
async function downloadAndStoreMedia(mediaId, mediaType, from) {
    try {
        // Step 1: Get media URL from WhatsApp
        const mediaInfoRes = await axios.get(
            `https://graph.facebook.com/v23.0/${mediaId}`,
            {
                headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` }
            }
        );

        const mediaUrl = mediaInfoRes.data.url;
        const mimeType = mediaInfoRes.data.mime_type || 'application/octet-stream';

        if (!mediaUrl) {
            console.warn("⚠️ No media URL returned for media ID:", mediaId);
            return null;
        }

        // Step 2: Download media from WhatsApp's servers
        const mediaRes = await axios.get(mediaUrl, {
            headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` },
            responseType: 'arraybuffer'
        });

        // Step 3: Determine file extension from mime type
        const extMap = {
            'image/jpeg': 'jpg',
            'image/png': 'png',
            'image/webp': 'webp',
            'image/gif': 'gif',
            'audio/ogg': 'ogg',
            'audio/mpeg': 'mp3',
            'audio/mp4': 'mp4',
            'audio/aac': 'aac',
            'video/mp4': 'mp4',
            'video/3gpp': '3gp',
            'application/pdf': 'pdf',
            'application/vnd.ms-excel': 'xls',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
            'application/msword': 'doc',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
        };
        const ext = extMap[mimeType] || mimeType.split('/')[1] || 'bin';

        // Step 4: Generate unique filename
        const timestamp = Date.now();
        const filename = `whatsapp-media/${from}/${mediaType}_${timestamp}_${mediaId}.${ext}`;

        // Step 5: Upload to Firebase Storage
        const bucket = storage.bucket();
        const file = bucket.file(filename);

        await file.save(Buffer.from(mediaRes.data), {
            metadata: {
                contentType: mimeType,
                metadata: {
                    source: 'whatsapp',
                    mediaId: mediaId,
                    from: from,
                    uploadedAt: new Date().toISOString()
                }
            }
        });

        // Step 6: Make the file publicly readable and get URL
        await file.makePublic();
        const publicUrl = `https://storage.googleapis.com/${bucket.name}/${filename}`;

        console.log(`✅ Media stored: ${publicUrl}`);

        return {
            url: publicUrl,
            filename,
            mimeType,
            mediaId,
            size: mediaRes.data.byteLength
        };
    } catch (error) {
        console.error("❌ Failed to download/store media:", error.response?.data || error.message);
        return null;
    }
}

const isBeta = () => String(process.env.BETA_TESTING || "").toLowerCase() === "true";
const getTestPhoneDigits = () => (process.env.TEST_PHONE || "").replace(/[^0-9]/g, "");
const toDigits = (s) => (s || "").replace(/[^0-9]/g, "");

async function sendTextRaw(toDigitsVal, body) {
    if (!toDigitsVal) return;
    try {
        const response = await axios.post(
            WHATSAPP_API_URL,
            {
                messaging_product: "whatsapp",
                to: toDigitsVal,
                type: "text",
                text: { body }
            },
            {
                headers: {
                    Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
                    "Content-Type": "application/json"
                }
            }
        );
        return response.data;
    } catch (e) {
        console.warn("⚠️ Failed to send text (beta/raw):", e.response?.data || e.message);
        return null;
    }
}

async function sendTextMessageBeta(to, body, meta = {}) {
    const originalToDigits = toDigits(to);
    const response = await sendTextRaw(originalToDigits, body);

    // Log outbound text message with status tracking
    try {
        const messageId = response?.messages?.[0]?.id;
        await db.collection("whatsappMessages").add({
            customer: originalToDigits.replace('+', ''),
            message_type: "text",
            text: body,
            direction: "outbound",
            order_number: meta.order_number || null,
            message_id: messageId || null,
            status: messageId ? "sent" : "failed",
            status_updated_at: new Date().toISOString(),
            timestamp: new Date().toISOString(),
        });

        // Update last_message_at on orders collection
        await updateOrderLastMessageAt(meta.order_number);
    } catch (logErr) {
        console.warn("⚠️ Failed to log outbound text message:", logErr);
    }

    // Mirror to tester if beta
    if (isBeta()) {
        const tester = getTestPhoneDigits();
        if (tester && tester !== originalToDigits) {
            const summaryLines = [
                "[BETA OUTGOING COPY]",
                `To: +${originalToDigits}`,
                meta.name ? `Name: ${meta.name}` : null,
                meta.order_number ? `Order: ${meta.order_number}` : null,
                meta.template ? `Template: ${meta.template}` : null,
                meta.language ? `Lang: ${meta.language}` : null,
                meta.type ? `Type: ${meta.type}` : "Type: text"
            ].filter(Boolean);
            const summary = summaryLines.join("\n");
            await sendTextRaw(tester, `${summary}\n\n${body}`);
        }
    }
}

// Find the confirmation doc for the exact message the customer replied to.
// WhatsApp button replies carry context.id = the wamid of the message whose
// button was tapped. We look that wamid up (confirmations.message_id first,
// then whatsappMessages.message_id -> order_number) so a customer with two
// open orders cancels/confirms the order they actually tapped on, not just
// the newest one. Falls back to the newest confirmation when there is no
// context (typed text) or the lookup finds nothing.
async function findConfirmationByOrderNumber(COL, phone_e164, orderNumber) {
    if (orderNumber == null || orderNumber === "") return null;
    const candidates = [];
    const asNum = Number(orderNumber);
    if (!Number.isNaN(asNum)) candidates.push(asNum);
    candidates.push(String(orderNumber));
    for (const value of candidates) {
        const snap = await db.collection(COL)
            .where("phone_e164", "==", phone_e164)
            .where("order_number", "==", value)
            .orderBy("confirmation_sent_at", "desc")
            .limit(1)
            .get();
        if (!snap.empty) return snap.docs[0];
    }
    return null;
}

async function resolveConfirmation(message, phone_e164) {
    const COL = process.env.CONFIRMATIONS_COLLECTION || "confirmations";
    const contextId = message?.context?.id || null;
    if (contextId) {
        try {
            // 1) Reply to the original confirmation template
            const direct = await db.collection(COL)
                .where("message_id", "==", contextId)
                .limit(1)
                .get();
            if (!direct.empty && direct.docs[0].data().phone_e164 === phone_e164) {
                return { data: direct.docs[0].data() || {}, ref: direct.docs[0].ref, source: "context_confirmation" };
            }
            // 2) Reply to a follow-up template (cancellation, Arabic, shipping...)
            const msgSnap = await db.collection("whatsappMessages")
                .where("message_id", "==", contextId)
                .limit(1)
                .get();
            const orderNumber = msgSnap.empty ? null : msgSnap.docs[0].data().order_number;
            const doc = await findConfirmationByOrderNumber(COL, phone_e164, orderNumber);
            if (doc) return { data: doc.data() || {}, ref: doc.ref, source: "context_message" };
            console.warn(`⚠️ Reply context ${contextId} did not map to an order for ${phone_e164}, using newest`);
        } catch (e) {
            console.warn("⚠️ Failed to resolve reply context, using newest:", e);
        }
    }
    try {
        const snap = await db.collection(COL)
            .where("phone_e164", "==", phone_e164)
            .orderBy("confirmation_sent_at", "desc")
            .limit(1)
            .get();
        if (snap.empty) return { data: {}, ref: null, source: "none" };
        return { data: snap.docs[0].data() || {}, ref: snap.docs[0].ref, source: "latest" };
    } catch (e) {
        console.warn("⚠️ Failed to fetch latest confirmation for", phone_e164, e);
        return { data: {}, ref: null, source: "none" };
    }
}

// Update last_message_at timestamp on orders collection for pagination/sorting
async function updateOrderLastMessageAt(orderNumber) {
    if (!orderNumber) return;
    try {
        const snapshot = await db.collection("orders")
            .where("order_number", "==", orderNumber)
            .limit(1)
            .get();
        if (!snapshot.empty) {
            await snapshot.docs[0].ref.update({
                last_message_at: new Date()
            });
        }
    } catch (err) {
        console.warn("⚠️ Failed to update last_message_at:", err);
    }
}

// Sent / delivered / read / failed updates for messages we sent.
export async function processStatuses(statuses) {
    for (const status of statuses) {
        const messageId = status.id;
        const statusType = status.status;
        const timestamp = status.timestamp;
        const recipientId = status.recipient_id;
        // WhatsApp sends the reason with a "failed" status. Keep it so the
        // dashboard can show why a message was not sent.
        const err = statusType === "failed" ? (status.errors?.[0] || null) : null;
        const errorFields = err ? {
            error_code: err.code ?? null,
            error_title: err.title || null,
            error_message: err.error_data?.details || err.message || null,
        } : {};
        if (err) console.warn(`❌ Message ${messageId} failed: ${err.code} ${err.title} ${err.error_data?.details || ""}`);

        console.log(`📊 Status update: ${statusType} for message ${messageId} to ${recipientId}`);

        // Update whatsappMessages collection
        try {
            const snapshot = await db.collection("whatsappMessages")
                .where("message_id", "==", messageId)
                .limit(1)
                .get();

            if (!snapshot.empty) {
                const doc = snapshot.docs[0];
                const currentStatus = doc.data().status || "pending";

                if (shouldUpdateStatus(currentStatus, statusType)) {
                    await doc.ref.update({
                        status: statusType,
                        status_updated_at: new Date(parseInt(timestamp) * 1000).toISOString(),
                        ...errorFields,
                    });
                    console.log(`✅ Updated message ${messageId} status: ${currentStatus} → ${statusType}`);
                }
            } else {
                console.warn(`⚠️ Message ${messageId} not found in whatsappMessages`);
            }
        } catch (err) {
            console.error(`❌ Failed to update status for ${messageId}:`, err);
        }

        // Update confirmations collection
        try {
            const confirmationsCol = process.env.CONFIRMATIONS_COLLECTION || "confirmations";
            const confirmSnapshot = await db.collection(confirmationsCol)
                .where("message_id", "==", messageId)
                .limit(1)
                .get();

            if (!confirmSnapshot.empty) {
                const doc = confirmSnapshot.docs[0];
                const currentStatus = doc.data().message_status || "pending";

                if (shouldUpdateStatus(currentStatus, statusType)) {
                    await doc.ref.update({
                        message_status: statusType,
                        status_updated_at: new Date(parseInt(timestamp) * 1000),
                        ...errorFields,
                    });
                    console.log(`✅ Updated confirmation message_status: ${currentStatus} → ${statusType}`);
                    if (err && currentStatus !== "failed") {
                        await alertTeam(`❌ Order #${doc.data().order_number}: the confirmation did not reach the customer (${errorFields.error_message || err.title || "no reason given"}).`);
                    }
                }
            }
        } catch (err) {
            console.warn("⚠️ Failed to update confirmation status:", err);
        }
    }
}

const CANCEL_TEXT = {
    en: {
        prefill: (n) => `I want to cancel my order#${n}`,
        shipped: (link) => `Unfortunately your order has already been shipped and can't be automatically cancelled, if you still wish to cancel your order please contact our customer support from here ${link}`,
        done: "Your order has been canceled",
        received: "We got your request to cancel. Our team will check it and get back to you here.",
    },
    ar: {
        prefill: (n) => `عايز الغي الاوردر، رقم الاوردر ${n}`,
        shipped: (link) => `للأسف طلبك اتشحن خلاص ومش بيتلغي أوتوماتيك، لو لسه حابب تلغي الطلب كلم خدمة العملاء من هنا.\n${link}`,
        done: "الاوردر اتلغى",
        received: "وصلنا طلبك بإلغاء الاوردر. فريقنا هيراجعه ويرد عليك هنا.",
    },
};

// Throws when Shopify can't answer, so we never guess that an order has not shipped.
async function isShipped(orderId) {
    const res = await axios.get(
        `https://${process.env.SHOPIFY_STORE}.myshopify.com/admin/api/2024-07/orders/${orderId}.json?fields=id,fulfillment_status`,
        { headers: { "X-Shopify-Access-Token": process.env.SHOPIFY_API_KEY } }
    );
    if (!res.data?.order) throw new Error("order not found in Shopify");
    return ["fulfilled", "partial", "partially_fulfilled"].includes(res.data.order.fulfillment_status);
}

// The customer tapped the final cancel button. Only say "canceled" once Shopify has it.
async function cancelOrder(from, resolved, lang) {
    const text = CANCEL_TEXT[lang];
    const order = resolved.data || {};
    const orderNumber = order.order_number ? String(order.order_number) : "";
    const reply = (body) => sendTextMessageBeta(from, body, { type: "text", order_number: order.order_number || null });

    let problem = null;
    try {
        if (!order.order_id) throw new Error("no order found for this number");
        if (await isShipped(order.order_id)) {
            const support = toDigits(process.env.SUPPORT_PHONE) || "201113315213";
            await reply(text.shipped(`https://wa.me/${support}?text=${encodeURIComponent(text.prefill(orderNumber))}`));
            return;
        }
        const result = await updateShopifyOrderTag(from, "🪦 Order Cancelled", resolved.ref);
        if (result.reason === "already_processing") return;
        if (!result.ok && result.reason !== "already_cancelled") problem = result.reason;
    } catch (e) {
        problem = e.message;
    }

    if (problem) {
        console.error(`❌ Cancel failed for order #${orderNumber}:`, problem);
        await alertTeam(`⚠️ +${from} asked to cancel order ${orderNumber ? `#${orderNumber}` : "(none found)"}, but the bot could not do it (${problem}). Please cancel it by hand and reply.`);
        await reply(text.received);
        return;
    }

    await reply(text.done);
    try {
        await sendWhatsappTemplate(process.env.SUPPORT_PHONE || "", "order_cancellation_request_en", {
            name: order.name || "Customer",
            order_number: orderNumber,
        });
    } catch (e) {
        console.error("❌ Error notifying support:", e.response?.data || e.message);
        await alertTeam(`🪦 +${from} cancelled order #${orderNumber}. Please cancel it in Shopify too.`);
    }
}

// One message from a customer: save it, tell the team, and act on button taps.
async function processMessage(message) {
    const from = message.from; // WhatsApp wa_id, usually digits without +
    const phone_e164 = from?.startsWith("+") ? from : `+${from}`;

    // Support interactive quick reply buttons and plain text/buttons
    const interactive = message.interactive;
    const buttonTitle = interactive?.button_reply?.title || message.button?.text || "";
    const buttonId = interactive?.button_reply?.id || message.button?.payload || "";
    const textBody = message.text?.body || "";

    // Raw button/text for exact Arabic match (do not lowercase)
    const rawInput = (buttonTitle || buttonId || textBody || "").trim();

    // Which order is this reply about? (uses the tapped message, not just the newest order)
    const resolved = await resolveConfirmation(message, phone_e164);
    const ctxData = resolved.data || {};
    console.log(`🔗 Reply from ${phone_e164} mapped to order #${ctxData.order_number || "?"} (${resolved.source})`);

    // Log every inbound message separately for analytics/traceability
    try {
        // Get order_number from latest confirmation for this customer
        const orderNumber = ctxData.order_number || null;

        // Check if message contains media and download/store it
        let mediaData = null;
        const messageType = message.type;
        if (MEDIA_TYPES.includes(messageType)) {
            const mediaObj = message[messageType]; // e.g., message.image, message.audio, etc.
            const mediaId = mediaObj?.id;
            if (mediaId) {
                console.log(`📥 Downloading ${messageType} media (ID: ${mediaId}) from ${from}`);
                mediaData = await downloadAndStoreMedia(mediaId, messageType, from);
            }
        }

        await db.collection("whatsappMessages").add({
            customer: from,
            message_type: message.type || null,
            text: textBody || null,
            button_title: buttonTitle || null,
            button_id: buttonId || null,
            raw: message,
            direction: "inbound",
            order_number: orderNumber,
            timestamp: new Date().toISOString(),
            // Media fields (null if not a media message)
            media_url: mediaData?.url || null,
            media_filename: mediaData?.filename || null,
            media_mime_type: mediaData?.mimeType || null,
            media_size: mediaData?.size || null,
            media_id: mediaData?.mediaId || null,
        });

        // Update last_message_at on orders collection
        await updateOrderLastMessageAt(orderNumber);
        // Send Telegram notification for inbound messages
        if (message.type === 'text' || message.type === 'button' || message.type === 'image' || message.type === 'audio' || message.type === 'video') {
            const messagePreview = message.text?.body ||
                message.button?.text ||
                (message.type === 'image' ? mediaData?.url || '📷 Image' :
                    (message.type === 'video' ? mediaData?.url || '🎥 Video' :
                        (message.type === 'audio' ? '🎤 Voice message' :
                            `[${message.type}]`)));

            await alertTeam(`🔔 ${orderNumber ? `#${orderNumber}` : 'No Order'}: ${messagePreview}\n\nFrom: +${from}`);
        }
    } catch (logErr) {
        console.warn("⚠️ Failed to log inbound message:", logErr);
        await alertTeam(`❌ A message from +${from} could not be saved, so it may be missing from the dashboard: ${rawInput || message.type}`);
    }


    // BETA: mirror incoming to tester
    try {
        if (isBeta()) {
            const tester = getTestPhoneDigits();
            const senderDigits = toDigits(from);
            if (tester && tester !== senderDigits) {
                const docData = ctxData;
                const hasDoc = docData && Object.keys(docData).length > 0;
                const lines = [
                    "[BETA INCOMING COPY]",
                    `From: ${phone_e164}`,
                    hasDoc ? null : "No Firestore entry found for this number.",
                    docData.name ? `Name: ${docData.name}` : null,
                    docData.order_number ? `Order: ${docData.order_number}` : null,
                    `Type: ${message.type || 'unknown'}`,
                    `Text/Button: ${rawInput || '(none)'}`,
                    `Timestamp: ${new Date().toISOString()}`
                ].filter(Boolean);
                await sendTextRaw(tester, lines.join("\n"));
            }
        }
    } catch (e) {
        console.warn("⚠️ Failed to mirror inbound to tester:", e);
    }

    // Handle Arabic language switch
    if (rawInput === "تغيير اللغة الي العربية") {
        try {
            const docData = ctxData;

const variables = {
                orderid: String(docData.order_number || ""),
                name: (docData.name?.split(" ")[0] || docData.name || "Customer"),
                address: (docData.address && String(docData.address).trim()) || "N/A",
                price: (docData.price != null && String(docData.price).trim() !== "" ? String(docData.price) : "0"),
            };

            await sendWhatsappTemplate(phone_e164, "order_confirmation_ar", variables);
            console.log(`✅ Sent Arabic confirmation to ${phone_e164}`);
        } catch (err) {
            console.error("❌ Error handling Arabic switch:", err.response?.data || err);
        }
        return;
    }

    // 🔹 Determine button action for English/Arabic flow (supports new button texts)
    const englishInputRaw = (buttonTitle || buttonId || textBody || "").trim();
    const userInputLower = englishInputRaw.toLowerCase();

    // English cancellation and navigation buttons
    const isInitCancelEn = userInputLower === "no, cancel or edit order"; // initial cancel from confirmation template
    const isSecondaryCancelEn = userInputLower === "cancel order"; // button inside cancellation template
    const isGoBackEn = userInputLower === "go back"; // inside cancellation template to return to confirmation

    // Arabic cancel trigger (initial)
    const isConfirm =
        userInputLower === "yes, confirm order" ||
        userInputLower === "confirm" ||
        userInputLower.includes("confirm order");
    // const isCancel =
    //     userInputLower === "no, cancel order" ||
    //     userInputLower === "cancel" ||
    //     userInputLower.includes("cancel order");
    const isReschedule =
        userInputLower === "i want to reschedule" ||
        userInputLower.includes("reschedule");
    const isTalkHuman =
        userInputLower === "i want to talk to a human" ||
        userInputLower.includes("talk to a human");

// Arabic buttons (use rawInput for exact match)
    const isArConfirm = rawInput === "ايوه، أكد الطلب";
    // Initial Arabic cancel/edit trigger from confirmation template
    const isInitCancelAr = rawInput === "لأ، عدل او الغي الطلب";
    // Inside Arabic cancellation template buttons
    const isArCancelProceed = rawInput === "الغي الاوردر";
    const isArEdit = rawInput === "اعدل الاوردر";
    const isArBack = rawInput === "الرجوع";
    const isArReschedule = rawInput === "عايز اأجل الطلب";
    const isArTalkHuman = rawInput === "عايز اكلم بني ادم";
    const isBackToEnglish = rawInput === "Change back to English"; // Arabic flow button

    // Go back (EN): resend original confirmation template
    if (isGoBackEn) {
        try {
            const docData = ctxData;
            const variables = {
                orderid: String(docData.order_number || ""),
                name: (docData.name?.split(" ")[0] || docData.name || "Customer"),
                address: (docData.address && String(docData.address).trim()) || "N/A",
                price: (docData.price != null && String(docData.price).trim() !== "" ? String(docData.price) : "0"),
            };

            await sendWhatsappTemplate(phone_e164, "order_confirmation", variables);
        } catch (err) {
            console.error("❌ Error sending order_confirmation on Go back:", err.response?.data || err);
        }
        return;
    }

    // Change back to English: resend English template with same variables
    if (isBackToEnglish) {
        try {
            const docData = ctxData;
const variables = {
                orderid: String(docData.order_number || ""),
                name: (docData.name?.split(" ")[0] || docData.name || "Customer"),
                address: (docData.address && String(docData.address).trim()) || "N/A",
                price: (docData.price != null && String(docData.price).trim() !== "" ? String(docData.price) : "0"),
            };

            await sendWhatsappTemplate(phone_e164, "order_confirmation", variables);
            console.log(`🔄 Switched back to English template for ${phone_e164}`);
        } catch (err) {
            console.error("❌ Error switching back to English:", err.response?.data || err);
        }
        return;
    }

    if (isConfirm || isArConfirm) {
        const result = await updateShopifyOrderTag(from, "✅ Order Confirmed", resolved.ref);
        if (result.reason === "already_processing") return; // a second tap while the first one runs
        const number = ctxData.order_number ? `#${ctxData.order_number}` : "(no order found)";
        if (result.reason === "already_cancelled" || result.reason === "no_order") {
            // Don't tell the customer it is on the way.
            await alertTeam(`⚠️ +${from} tapped confirm on order ${number}, but ${result.reason === "no_order" ? "no order is waiting for this number" : "that order is cancelled"}. Please reply to them.`);
            return;
        }
        if (!result.ok && result.reason !== "already_confirmed") {
            await alertTeam(`⚠️ +${from} confirmed order ${number}, but Shopify did not save it (${result.reason}). Please tag it "✅ Order Confirmed" by hand.`);
        }

        // Log a separate confirmation event with language and send shipping template
        try {
            const docData = ctxData;
            const language = isArConfirm ? "ar" : "en";

            // Record confirmation event with language
            await db.collection("whatsappInteractions").add({
                customer: from,
                event: "confirmed",
                language,
                order_number: docData.order_number || null,
                timestamp: new Date().toISOString(),
            });

            // Build variables for shipping template (reuse same fields)
const variables = {
                orderid: String(docData.order_number || ""),
                name: (docData.name?.split(" ")[0] || docData.name || "Customer"),
                address: (docData.address && String(docData.address).trim()) || "N/A",
                price: (docData.price != null && String(docData.price).trim() !== "" ? String(docData.price) : "0"),
            };

            const shippingTemplate = language === "ar" ? "order_shipping_ar" : "order_shipping_en";
            await sendWhatsappTemplate(phone_e164, shippingTemplate, variables);
            console.log(`📦 Sent shipping template (${shippingTemplate}) to ${phone_e164}`);
        } catch (logErr) {
            console.error("⚠️ Post-confirmation handling failed:", logErr);
        }
    } else if (isInitCancelEn || isInitCancelAr) {
        // Step 1: send the cancellation template (EN/AR)
        try {
            if (resolved.ref) {
                const docData = ctxData;

                const variables = {
                    orderid: String(docData.order_number || ""),
                    name: (docData.name?.split(" ")[0] || docData.name || "Customer"),
                    address: (docData.address && String(docData.address).trim()) || "N/A",
                    price: (docData.price != null && String(docData.price).trim() !== "" ? String(docData.price) : "0"),
                };

                const tmpl = isInitCancelEn ? "order_cancellation_en" : "order_cancellation_ar";
                await sendWhatsappTemplate(phone_e164, tmpl, {}, variables);
                console.log(`🛑 Sent cancellation template (${tmpl}) to ${phone_e164} for order ${variables.orderid}`);
            } else {
                console.log(`⚠️ No order found for ${phone_e164} to cancel`);
            }

        } catch (error) {
            console.error("❌ Error sending cancellation template:", error.response?.data || error);
        }
    } else if (isSecondaryCancelEn) {
        // Step 2 (EN): Cancel Order button inside the cancellation template
        await cancelOrder(from, resolved, "en");
    } else if (isArBack) {
        // AR: Back inside cancellation → resend Arabic confirmation
        try {
            const docData = ctxData;
            const variables = {
                orderid: String(docData.order_number || ""),
                name: (docData.name?.split(" ")[0] || docData.name || "Customer"),
                address: (docData.address && String(docData.address).trim()) || "N/A",
                price: (docData.price != null && String(docData.price).trim() !== "" ? String(docData.price) : "0"),
            };
            await sendWhatsappTemplate(phone_e164, "order_confirmation_ar", variables);
        } catch (error) {
            console.error("❌ Error resending Arabic confirmation:", error.response?.data || error);
        }
    } else if (isArCancelProceed) {
        // Step 2 (AR)
        await cancelOrder(from, resolved, "ar");
    } else if (isArEdit) {
        // AR: Edit inside cancellation template
        try {
            const docData = ctxData;
            const orderNumber = docData.order_number ? String(docData.order_number) : "";
            const supportDigits = (process.env.SUPPORT_PHONE || "").replace(/[^0-9]/g, "");
            const txt = `عايز اعدل الطلب ${orderNumber ? `#${orderNumber}` : ""}`.trim();
            const link = supportDigits ? `https://wa.me/${supportDigits}?text=${encodeURIComponent(txt)}` : `https://wa.me/201113315213?text=${encodeURIComponent(txt)}`;
            const body = `لو حابب تعدل على طلبك كلم خدمة العملاء من هنا وقولهم التعديل.\n${link}`;
            await sendTextMessageBeta(phone_e164, body, { type: 'text', order_number: orderNumber });
        } catch (error) {
            console.error("❌ Error sending AR edit link:", error.response?.data || error);
        }
    } else if (userInputLower === "edit order") {
        // Edit Order: send link with prefilled text including order number
        try {
            const docData = ctxData;
            const orderNumber = docData.order_number ? String(docData.order_number) : "";
            const supportDigits = (process.env.SUPPORT_PHONE || "").replace(/[^0-9]/g, "");
            const txt = `I want to edit Order #${orderNumber}`.trim();
            const link = supportDigits ? `https://wa.me/${supportDigits}?text=${encodeURIComponent(txt)}` : `https://wa.me/201113315213?text=${encodeURIComponent(txt)}`;
            const body = `If you wish to edit your order please contact the customer support from here with your edit ${link}`;
            await sendTextMessageBeta(phone_e164, body, { type: 'text', order_number: orderNumber });
        } catch (error) {
            console.error("❌ Error sending edit order link:", error.response?.data || error);
        }
    } else if (isReschedule || isArReschedule) {
        // Send reschedule link (dynamic SUPPORT_PHONE and include order number in text) with EN/AR variants
        try {
            const supportDigits = (process.env.SUPPORT_PHONE || "").replace(/[^0-9]/g, "");

            // Order number for the order this reply is about
            let orderNumber = "";
            try {
                const docData = ctxData;
                orderNumber = docData.order_number ? String(docData.order_number) : "";
            } catch (e) {
                console.warn("⚠️ Could not fetch order_number for reschedule:", e);
            }

            const isArabic = !!isArReschedule;
            const text = isArabic
                ? `عايز اأجل الطلب${orderNumber ? ` رقم #${orderNumber}` : ""}`
                : `I want to reschedule${orderNumber ? ` Order #${orderNumber}` : ""}`;
            const link = supportDigits ? `https://wa.me/${supportDigits}?text=${encodeURIComponent(text)}` : null;
            const body = link
                ? (isArabic
                    ? `أجل طلبك من هنا:\n${link}`
                    : `Reschedule your delivery:\n${link}`)
                : (isArabic
                    ? "اتواصل معانا على الرقم ده 01113331259."
                    : "Contact us through this number 01113331259.");

            await sendTextMessageBeta(phone_e164, body, { type: 'text' });

            // Log reschedule event separately
            try {
                await db.collection("whatsappInteractions").add({
                    customer: from,
                    event: "reschedule",
                    language: isArabic ? "ar" : "en",
                    order_number: orderNumber || null,
                    timestamp: new Date().toISOString(),
                });
            } catch (e) {
                console.warn("⚠️ Failed to log reschedule event:", e);
            }

            console.log(`🗓️ Sent reschedule link to ${phone_e164}`);
        } catch (err) {
            console.error("❌ Error sending reschedule link:", err.response?.data || err);
        }
    } else if (isTalkHuman || isArTalkHuman) {
        // Send contact human link (dynamic SUPPORT_PHONE) with EN/AR variants
        try {
            const supportDigits = (process.env.SUPPORT_PHONE || "").replace(/[^0-9]/g, "");
            const isArabic = !!isArTalkHuman;

            // Optionally include order number in the event log (not needed in the link)
            let orderNumber = "";
            try {
                const docData = ctxData;
                orderNumber = docData.order_number ? String(docData.order_number) : "";
            } catch (e) {
                console.warn("⚠️ Could not fetch order_number for talk-to-human:", e);
            }

            const link = supportDigits ? `https://wa.me/${supportDigits}` : null;
            const body = link
                ? (isArabic
                    ? `كلم خدمة العملاء:\n${link}`
                    : `Contact Customer Support:\n${link}\n\nTap the link to start a chat with our team.`)
                : (isArabic
                    ? "اتواصل معانا على الرقم ده 01113331259."
                    : "Contact us through this number 01113331259.");

            await sendTextMessageBeta(phone_e164, body, { type: 'text' });

            // Log talk_to_human event separately
            try {
                await db.collection("whatsappInteractions").add({
                    customer: from,
                    event: "talk_to_human",
                    language: isArabic ? "ar" : "en",
                    order_number: orderNumber || null,
                    timestamp: new Date().toISOString(),
                });
            } catch (e) {
                console.warn("⚠️ Failed to log talk_to_human event:", e);
            }

            console.log(`👤 Sent contact support link to ${phone_e164}`);
        } catch (err) {
            console.error("❌ Error sending support link:", err.response?.data || err);
        }
    } else {
        console.log(`ℹ️ Received message from ${from} but no recognized button clicked`);
    }

    // Optional: log button response to Firestore
    await db.collection("whatsappInteractions").add({
        customer: from,
        button: englishInputRaw || rawInput,
        rawMessage: message,
        timestamp: new Date().toISOString()
    });
}

// Meta repeats an event when it gets no quick answer, and can put several messages in one request.
async function handleMessageOnce(message) {
    const claim = message.id ? await claimEvent(`wa_${message.id}`) : { state: "new", finish: async () => {} };
    if (claim.state === "done") {
        console.log(`⏭️ Message ${message.id} was already handled`);
        return true;
    }
    // Still running. Answer with an error so Meta asks again later.
    if (claim.state === "busy") return false;

    try {
        await processMessage(message);
    } catch (error) {
        // Part of the work may be done, so running it again could message the customer twice.
        console.error("❌ Error handling a message:", error);
        await alertTeam(`❌ The bot could not finish handling a message from +${message.from} (${error.message}). Please check the chat.`);
    }
    await claim.finish();
    return true;
}

export default async function handler(req, res) {
    if (req.method === "GET") {
        // Verification for WhatsApp webhook
        const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
        const mode = req.query["hub.mode"];
        const token = req.query["hub.verify_token"];
        const challenge = req.query["hub.challenge"];

        if (mode && token === VERIFY_TOKEN) return res.status(200).send(challenge);
        return res.status(403).send("Forbidden");
    }

    if (req.method === "POST") {
        try {
            const values = (req.body?.entry || []).flatMap((e) => (e.changes || []).map((c) => c.value || {}));
            let finished = true;
            for (const value of values) {
                if (value.statuses?.length) await processStatuses(value.statuses);
                for (const message of value.messages || []) {
                    if (!(await handleMessageOnce(message))) finished = false;
                }
            }
            return finished ? res.status(200).send("OK") : res.status(503).send("Try again");
        } catch (error) {
            console.error("❌ Error in whatsappWebhook:", error);
            return res.status(500).send("Error");
        }
    }

    return res.status(405).send("Method not allowed");
}
