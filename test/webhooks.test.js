import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { net, docs, reset } from "./fakes.js";

const { default: webhook } = await import("../api/whatsappWebhook.js");
const { processOrder } = await import("../api/shopifyWebhook.js");

const PHONE = "201012345678";
const order = (n = 1) => ({ orderId: 100 + n, orderNumber: n, phone: "01012345678", firstName: "Test", fullName: "Test Person", address: "Cairo", price: "460" });
const tap = (text, id, context) => ({ from: PHONE, id, type: "button", button: { text }, ...(context && { context: { id: context } }) });

async function post(...messages) {
    const res = { code: 0, status(c) { this.code = c; return this; }, send() { return this; } };
    await webhook({ method: "POST", body: { entry: [{ changes: [{ value: { messages } }] }] } }, res);
    return res.code;
}
const statuses = async (list) => {
    const res = { status() { return this; }, send() { return this; } };
    await webhook({ method: "POST", body: { entry: [{ changes: [{ value: { statuses: list } }] }] } }, res);
};
const texts = () => net.sent.filter((m) => m.text).map((m) => m.text);
const templates = () => net.sent.filter((m) => m.template).map((m) => m.template);

beforeEach(reset);

test("a new order is saved, tagged and sent once, even when Shopify sends it twice at once", async () => {
    await Promise.all([processOrder(order()), processOrder(order())]);
    await processOrder(order());
    assert.deepEqual(templates(), ["order_confirmation"]);
    assert.equal(docs("orders").length, 1);
    assert.equal(docs("orders")[0].message_status, "sent");
    assert.equal(net.tags[101], "⚠ Confirmation Pending");
});

test("a busy WhatsApp is tried again, and the customer gets one message", async () => {
    net.whatsappErrors = [500, 429];
    await processOrder(order(), [0, 0, 0]);
    assert.deepEqual(templates(), ["order_confirmation"]);
    assert.equal(docs("orders")[0].message_status, "sent");
});

test("a refused confirmation is marked failed and not repeated", async () => {
    net.whatsappErrors = [400];
    await assert.rejects(processOrder(order(), [0, 0, 0]), /WhatsApp error 400/);
    assert.equal(docs("orders")[0].message_status, "failed");
    assert.equal(net.sent.length, 0);
});

test("it stops after 4 tries", async () => {
    net.whatsappErrors = [500, 500, 500, 500];
    await assert.rejects(processOrder(order(), [0, 0, 0]));
    assert.equal(net.sent.length, 0);
    assert.equal(net.whatsappErrors.length, 0);
});

test("confirm works, and Meta repeating the event changes nothing", async () => {
    await processOrder(order());
    assert.equal(await post(tap("Yes, confirm order", "wamid.1")), 200);
    assert.equal(await post(tap("Yes, confirm order", "wamid.1")), 200);
    assert.equal(net.tags[101], "✅ Order Confirmed");
    assert.deepEqual(templates(), ["order_confirmation", "order_shipping_en"]);
    assert.equal(docs("whatsappMessages").filter((m) => m.direction === "inbound").length, 1);
});

test("every message in one request is handled", async () => {
    await post({ from: PHONE, id: "wamid.a", type: "text", text: { body: "one" } }, { from: PHONE, id: "wamid.b", type: "text", text: { body: "two <3 & more" } });
    assert.deepEqual(docs("whatsappMessages").map((m) => m.text), ["one", "two <3 & more"]);
    assert.equal(net.telegram.length, 2);
});

test("cancel tells the customer only after Shopify saved it", async () => {
    await processOrder(order());
    await post(tap("Cancel Order", "wamid.c"));
    assert.equal(net.tags[101], "🪦 Order Cancelled");
    assert.deepEqual(texts(), ["Your order has been canceled"]);
    assert.equal(docs("orders")[0].status, "cancelled");
});

for (const button of ["Cancel Order", "الغي الاوردر"]) {
    test(`cancel with Shopify down tells only the team and can be repeated: ${button}`, async () => {
        await processOrder(order());
        net.shopifyDown = true;
        await post(tap(button, "wamid.d"));
        assert.equal(texts().length, 0);
        assert.ok(net.telegram.some((t) => t.includes("asked to cancel order #1")));
        assert.equal(docs("orders")[0].status, "pending");
        net.shopifyDown = false;
        await post(tap(button, "wamid.e"));
        assert.equal(net.tags[101], "🪦 Order Cancelled");
    });
}

test("a shipped or partly shipped order is not cancelled", async () => {
    for (const [i, state] of ["fulfilled", "partial"].entries()) {
        reset();
        await processOrder(order());
        net.fulfillment = state;
        await post(tap("Cancel Order", `wamid.s${i}`));
        assert.match(texts()[0], /already been shipped/);
        assert.equal(net.tags[101], "⚠ Confirmation Pending");
    }
});

test("confirm with Shopify down keeps the order open and alerts the team", async () => {
    await processOrder(order());
    net.shopifyDown = true;
    await post(tap("Yes, confirm order", "wamid.f"));
    assert.equal(docs("orders")[0].status, "pending");
    assert.ok(net.telegram.some((t) => t.includes("Shopify did not save it")));
});

test("confirming a cancelled order does not say it is on the way", async () => {
    await processOrder(order());
    await post(tap("Cancel Order", "wamid.g"));
    await post(tap("Yes, confirm order", "wamid.h", docs("orders")[0].message_id));
    assert.ok(!templates().includes("order_shipping_en"));
    assert.ok(net.telegram.some((t) => t.includes("that order is cancelled")));
});

test("two open orders: the tapped one is cancelled", async () => {
    await processOrder(order(1));
    await processOrder(order(2));
    const first = docs("orders").find((o) => o.order_number === 1);
    await post(tap("Cancel Order", "wamid.i", first.message_id));
    assert.equal(net.tags[101], "🪦 Order Cancelled");
    assert.equal(net.tags[102], "⚠ Confirmation Pending");
});

test("a confirmation that never arrives alerts the team once", async () => {
    await processOrder(order());
    const id = docs("orders")[0].message_id;
    const failed = { id, status: "failed", timestamp: "1700000000", errors: [{ code: 131026, title: "Message undeliverable" }] };
    await statuses([failed]);
    await statuses([failed]);
    assert.equal(net.telegram.filter((t) => t.includes("did not reach the customer")).length, 1);
});
