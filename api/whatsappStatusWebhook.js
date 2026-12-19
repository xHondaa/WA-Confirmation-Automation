import db from "../firebaseAdmin.js";

// Status hierarchy: only allow upgrades, never downgrades
const STATUS_RANK = { pending: 0, sent: 1, delivered: 2, read: 3, failed: -1 };

function shouldUpdateStatus(currentStatus, newStatus) {
    if (newStatus === "failed") return true;
    const current = STATUS_RANK[currentStatus] ?? -1;
    const next = STATUS_RANK[newStatus] ?? -1;
    return next > current;
}

/**
 * Handles WhatsApp status updates for sent messages
 * Webhook receives: sent, delivered, read, failed statuses
 */
export default async function handler(req, res) {
    if (req.method === "GET") {
        const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
        const mode = req.query["hub.mode"];
        const token = req.query["hub.verify_token"];
        const challenge = req.query["hub.challenge"];

        if (mode && token === VERIFY_TOKEN) return res.status(200).send(challenge);
        return res.status(403).send("Forbidden");
    }

    if (req.method === "POST") {
        try {
            const data = req.body;

            const statuses = data?.entry?.[0]?.changes?.[0]?.value?.statuses;

            if (!statuses || statuses.length === 0) {
                return res.status(200).send("No status updates");
            }

            for (const status of statuses) {
                const messageId = status.id;
                const statusType = status.status; // "sent", "delivered", "read", "failed"
                const timestamp = status.timestamp;
                const recipientId = status.recipient_id;
                // WhatsApp sends the reason with a "failed" status. Keep it for the dashboard.
                const err = statusType === "failed" ? (status.errors?.[0] || null) : null;
                const errorFields = err ? {
                    error_code: err.code ?? null,
                    error_title: err.title || null,
                    error_message: err.error_data?.details || err.message || null,
                } : {};
                if (err) console.warn(`❌ Message ${messageId} failed: ${err.code} ${err.title} ${err.error_data?.details || ""}`);

                console.log(`📊 Status update: ${statusType} for message ${messageId} to ${recipientId}`);

                // 1) Update whatsappMessages collection
                try {
                    const messagesRef = db.collection("whatsappMessages");
                    const snapshot = await messagesRef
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
                        } else {
                            console.log(`⏭️ Skipped status update for ${messageId}: ${currentStatus} → ${statusType} (not an upgrade)`);
                        }
                    } else {
                        console.warn(`⚠️ Message ${messageId} not found in whatsappMessages`);
                    }
                } catch (updateErr) {
                    console.error(`❌ Failed to update status for message ${messageId}:`, updateErr);
                }

                // 2) Update confirmations collection (query by message_id for efficiency)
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
                        }
                    }
                } catch (confirmErr) {
                    console.warn("⚠️ Failed to update confirmation status:", confirmErr);
                }
            }

            return res.status(200).send("OK");
        } catch (error) {
            console.error("❌ Error in whatsappStatusWebhook:", error);
            return res.status(500).send("Error");
        }
    }

    return res.status(405).send("Method not allowed");
}