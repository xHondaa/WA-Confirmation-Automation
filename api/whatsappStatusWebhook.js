import { processStatuses } from "./whatsappWebhook.js";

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
            const values = (req.body?.entry || []).flatMap((e) => (e.changes || []).map((c) => c.value || {}));
            for (const value of values) {
                if (value.statuses?.length) await processStatuses(value.statuses);
            }
            return res.status(200).send("OK");
        } catch (error) {
            console.error("❌ Error in whatsappStatusWebhook:", error);
            return res.status(500).send("Error");
        }
    }

    return res.status(405).send("Method not allowed");
}