// Checks that a webhook really comes from Shopify or Meta, using the signature
// they put on every request.
//
// SHOPIFY_WEBHOOK_SECRET: from Shopify admin, Settings > Notifications > Webhooks
//   (or the app's client secret, if an app created the webhook).
// META_APP_SECRET: from the Meta app, App settings > Basic.
//
// Until a secret is set, that check is off and requests pass as before.
import crypto from "node:crypto";
import { alertTeam } from "./telegram.js";

const SOURCES = {
    shopify: { env: "SHOPIFY_WEBHOOK_SECRET", header: "x-shopify-hmac-sha256", encoding: "base64", prefix: "" },
    meta: { env: "META_APP_SECRET", header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
};

// For express.json({ verify }): the signature covers the exact bytes sent.
export function keepRawBody(req, _res, buf) {
    req.rawBody = buf;
}

export function signatureOk({ encoding, prefix }, secret, rawBody, given) {
    if (!rawBody || !given) return false;
    const want = Buffer.from(prefix + crypto.createHmac("sha256", secret).update(rawBody).digest(encoding));
    const got = Buffer.from(String(given));
    return want.length === got.length && crypto.timingSafeEqual(want, got);
}

export function requireSignature(name, alert = alertTeam) {
    const source = SOURCES[name];
    let lastAlert = 0;
    if (!process.env[source.env]) console.warn(`⚠️ ${source.env} is not set: ${name} webhooks are not checked`);

    return function checkSignature(req, res, next) {
        const secret = (process.env[source.env] || "").trim();
        if (!secret || signatureOk(source, secret, req.rawBody, req.headers[source.header])) return next();

        console.warn(`🚫 Refused a ${name} webhook with a bad signature`);
        // At most one ping an hour. A wrong secret would block every real event.
        if (Date.now() - lastAlert > 3600e3) {
            lastAlert = Date.now();
            alert(`🚫 The bot refused a ${name} event that failed the signature check. If orders or chats stopped coming in, ${source.env} in Railway is wrong.`);
        }
        return res.status(401).send("Bad signature");
    };
}
