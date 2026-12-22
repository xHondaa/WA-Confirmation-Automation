import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import { normalizeE164, orderPhone } from "../lib/phone.js";
import { keepRawBody, requireSignature } from "../lib/verifyWebhook.js";

test("phone numbers", () => {
    const cases = {
        "01012345678": "+201012345678", "+20 101 234 5678": "+201012345678", "201012345678": "+201012345678",
        "1012345678": "+201012345678", "+2001012345678": "+201012345678", "00201012345678": "+201012345678",
        "٠١٠١٢٣٤٥٦٧٨": "+201012345678", "+01012345678": "+201012345678",
        "+447911123456": "+447911123456", "447911123456": "+447911123456", "00966501234567": "+966501234567", "+12025550123": "+12025550123",
    };
    for (const [raw, want] of Object.entries(cases)) assert.equal(normalizeE164(raw), want, raw);
    for (const raw of ["", null, "abc"]) assert.equal(normalizeE164(raw), null);
});

async function hit(name, headers, body, alerts = []) {
    const app = express();
    app.use(express.json({ verify: keepRawBody }));
    app.post("/x", requireSignature(name, (t) => alerts.push(t)), (_q, r) => r.send("ok"));
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    try {
        return (await fetch(`http://127.0.0.1:${server.address().port}/x`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })).status;
    } finally { server.close(); }
}
const body = '{"id": 1,  "name":"طلب"}'; // odd spacing on purpose: the exact bytes count
const sign = (secret, enc) => crypto.createHmac("sha256", secret).update(body).digest(enc);

test("signatures: right passes, wrong and missing are refused, no secret means no check", async (t) => {
    t.after(() => { delete process.env.SHOPIFY_WEBHOOK_SECRET; delete process.env.META_APP_SECRET; });
    assert.equal(await hit("shopify", {}, body), 200);
    process.env.SHOPIFY_WEBHOOK_SECRET = "s1";
    process.env.META_APP_SECRET = "m1";
    assert.equal(await hit("shopify", { "x-shopify-hmac-sha256": sign("s1", "base64") }, body), 200);
    assert.equal(await hit("meta", { "x-hub-signature-256": "sha256=" + sign("m1", "hex") }, body), 200);
    const alerts = [];
    assert.equal(await hit("shopify", { "x-shopify-hmac-sha256": sign("other", "base64") }, body, alerts), 401);
    assert.equal(alerts.length, 1);
    assert.equal(await hit("meta", {}, body), 401);
});

test("the number on the order wins over the customer record", () => {
    const customer = { phone: "+201000000009", default_address: { phone: "01000000008" } };
    assert.equal(orderPhone({ customer, shipping_address: { phone: "01000000001" } }), "01000000001");
    assert.equal(orderPhone({ customer, billing_address: { phone: "" }, shipping_address: { phone: null } }), "+201000000009");
    assert.equal(orderPhone({}), null);
});

test("an extra 0 after +20 gives the same number as the reply", () => {
    assert.equal(normalizeE164("+2001000000001"), normalizeE164("201000000001"));
});
