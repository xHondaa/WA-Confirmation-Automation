// In-memory stand-ins for Firestore, Shopify, WhatsApp and Telegram.
import { mock } from "node:test";

export const store = new Map(); // collection -> Map(id -> data)
export const net = { sent: [], telegram: [], tags: {}, fulfillment: null, shopifyDown: false, whatsappErrors: [] };
let nextId = 1;

export function reset() {
    store.clear();
    Object.assign(net, { sent: [], telegram: [], tags: {}, fulfillment: null, shopifyDown: false, whatsappErrors: [] });
}
export const docs = (col) => [...(store.get(col) || new Map()).values()];

function docRef(col, id) {
    const rows = () => { if (!store.has(col)) store.set(col, new Map()); return store.get(col); };
    const ref = {
        id,
        get: async () => ({ exists: rows().has(id), id, ref, data: () => rows().get(id) }),
        set: async (d, o) => void rows().set(id, o?.merge ? { ...rows().get(id), ...d } : { ...d }),
        update: async (d) => {
            for (const [k, v] of Object.entries(d)) if (v === undefined) throw new Error(`undefined field ${k}`);
            if (!rows().has(id)) throw new Error("no doc");
            rows().set(id, { ...rows().get(id), ...d });
        },
    };
    return ref;
}
function collection(col) {
    const q = (filters = [], order = null, max = Infinity) => ({
        where: (f, _op, v) => q([...filters, [f, v]], order, max),
        orderBy: (f) => q(filters, f, max),
        limit: (n) => q(filters, order, n),
        get: async () => {
            let rows = [...(store.get(col) || new Map())].filter(([, d]) => filters.every(([f, v]) => d[f] === v));
            if (order) rows.sort((a, b) => +b[1][order] - +a[1][order]);
            const list = rows.slice(0, max).map(([id, d]) => ({ id, ref: docRef(col, id), data: () => d }));
            return { empty: !list.length, docs: list };
        },
    });
    return {
        ...q(),
        doc: (id) => docRef(col, id),
        add: async (d) => {
            for (const [k, v] of Object.entries(d)) if (v === undefined) throw new Error(`undefined field ${k}`);
            const ref = docRef(col, `auto${nextId++}`);
            await ref.set(d);
            return ref;
        },
    };
}
let lock = Promise.resolve();
const db = {
    collection,
    runTransaction: (fn) => {
        const run = lock.then(() => fn({ get: (r) => r.get(), set: (r, d) => r.set(d), update: (r, d) => r.update(d) }));
        lock = run.catch(() => {});
        return run;
    },
};

const fail = (status, message) => Object.assign(new Error(message), { response: { status, data: { error: { code: status, message } } } });
const orderId = (url) => url.match(/orders\/(\d+)/)[1];
const axios = {
    get: async (url) => {
        if (net.shopifyDown) throw fail(503, "Shopify is down");
        return { data: { order: { id: orderId(url), tags: net.tags[orderId(url)] || "", fulfillment_status: net.fulfillment } } };
    },
    put: async (url, body) => {
        if (net.shopifyDown) throw fail(503, "Shopify is down");
        net.tags[orderId(url)] = body.order.tags;
        return { status: 200, data: { order: body.order } };
    },
    post: async (_url, body) => {
        const status = net.whatsappErrors.shift();
        if (status) throw fail(status, `WhatsApp error ${status}`);
        net.sent.push(body.type === "text" ? { to: body.to, text: body.text.body } : { to: body.to, template: body.template.name });
        return { data: { messages: [{ id: `wamid.out${nextId++}` }] } };
    },
};

mock.module("../firebaseAdmin.js", { defaultExport: db, namedExports: { storage: {}, auth: {} } });
mock.module("axios", { defaultExport: axios });
globalThis.fetch = async (_url, o) => { net.telegram.push(JSON.parse(o.body).text); return { ok: true }; };
Object.assign(process.env, {
    MODE: "production", SHOPIFY_STORE: "test", SHOPIFY_API_KEY: "x", TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "1",
    SUPPORT_PHONE: "201000000000", CONFIRMATIONS_COLLECTION: "orders",
});
for (const k of ["log", "warn", "error"]) console[k] = () => {};
