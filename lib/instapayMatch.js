// Pure helpers for InstaPay auto confirm: read the bank SMS / InstaPay notification,
// compare names across Arabic and English, and pick the matching order.
// No network or database here, so it can be tested on its own (npm test).

const ARABIC_DIGITS = { "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4", "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9" };

function westernDigits(s) {
    return String(s || "").replace(/[٠-٩]/g, d => ARABIC_DIGITS[d]);
}

function toAmount(raw) {
    if (raw == null) return null;
    const n = Number(String(raw).replace(/,/g, ""));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

// Reads one of:
//  - Bank AlAhly SMS: "تم إضافة تحويل لحظي لحسابكم رقم XXXX بمبلغ 500.00 جم من <name> رقم مرجعي <ref> يوم DD-MM الساعة HH:MM ..."
//  - InstaPay app notification: "You have received 955.00 EGP from someone@instapay"
// Returns null when the text is not an incoming transfer.
export function parseCredit(text) {
    const t = westernDigits(text).replace(/\s+/g, " ").trim();
    if (!t) return null;

    // Bank AlAhly SMS (Arabic)
    if (/تحويل/.test(t) && /بمبلغ/.test(t)) {
        const amount = toAmount(t.match(/بمبلغ\s*([\d,]+(?:\.\d+)?)/)?.[1]);
        if (amount == null) return null;
        const name = t.match(/(?:جم|جنيه|EGP)\s+من\s+(.+?)\s+رقم\s+مرجعي/)?.[1]?.trim() || null;
        const reference = t.match(/رقم\s+مرجعي\s*:?\s*(\d+)/)?.[1] || null;
        const day = t.match(/يوم\s+(\d{1,2}-\d{1,2}(?:-\d{2,4})?)/)?.[1] || null;
        const time = t.match(/الساعة\s+(\d{1,2}:\d{2})/)?.[1] || null;
        return { source: "ahly_sms", amount, name, handle: null, reference, day, time };
    }

    // InstaPay app notification (English)
    const en = t.match(/received\s+([\d,]+(?:\.\d+)?)\s*EGP\s+from\s+(\S+)/i);
    if (en) {
        const amount = toAmount(en[1]);
        if (amount == null) return null;
        const from = en[2].replace(/[.,]$/, "");
        const isHandle = /@instapay$/i.test(from);
        return { source: "instapay_notification", amount, name: isHandle ? null : from, handle: isHandle ? from.toLowerCase() : null, reference: null, day: null, time: null };
    }
    return null;
}

// ---------- names: a rough "sound key" so منى احمد and Mona Ahmed compare equal ----------
// Vowels, ع, ء, و and ي are dropped on both sides because English spellings of them vary the most.
const AR_MAP = {
    "ب": "b", "ت": "t", "ث": "s", "ج": "g", "ح": "h", "خ": "k", "د": "d", "ذ": "z", "ر": "r", "ز": "z",
    "س": "s", "ش": "s", "ص": "s", "ض": "d", "ط": "t", "ظ": "z", "غ": "g", "ف": "f", "ق": "k", "ك": "k",
    "ل": "l", "م": "m", "ن": "n", "ه": "h", "ة": "",
};

export function soundKey(word) {
    let w = String(word || "").toLowerCase().trim();
    if (!w) return "";
    let out = "";
    if (/[\u0600-\u06FF]/.test(w)) {
        for (const ch of w) out += AR_MAP[ch] ?? "";
    } else {
        w = w.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
            .replace(/sh/g, "s").replace(/kh/g, "k").replace(/th/g, "t").replace(/dh/g, "d")
            .replace(/gh/g, "g").replace(/ph/g, "f").replace(/ch/g, "s")
            .replace(/j/g, "g").replace(/q/g, "k").replace(/c/g, "k").replace(/x/g, "ks")
            .replace(/v/g, "f").replace(/p/g, "b")
            .replace(/[^a-z]/g, "").replace(/[aeiouyw']/g, "");
        out = w;
    }
    return out.replace(/(.)\1+/g, "$1"); // "Youssef" and "يوسف" both end up "sf"
}

function splitName(name) {
    return String(name || "")
        // "عبد العظيم" / "Abd El Azim" are one name
        .replace(/عبد\s+ال/g, "عبدال").replace(/\babd\s*[ae]l[\s-]+/gi, "abdel")
        .replace(/\b(el|al)[\s-]+/gi, "el")
        .split(/[\s,._@\-]+/).filter(Boolean);
}

// How well the payer's name fits the customer's name: 0..1.
// The customer's first name must match; then each other customer token that matches adds to the score.
export function nameScore(payerName, customerName) {
    const payer = new Set(splitName(payerName).map(soundKey).filter(k => k.length >= 1));
    const cust = splitName(customerName).map(soundKey).filter(k => k.length >= 1);
    if (!payer.size || !cust.length) return 0;
    if (!payer.has(cust[0])) return 0;
    const hits = cust.filter(k => payer.has(k)).length;
    return hits / cust.length;
}

// An InstaPay handle like "monaahmed7@instapay" against a customer name.
export function handleScore(handle, customerName) {
    if (!handle) return 0;
    const h = soundKey(handle.split("@")[0].replace(/\d+/g, ""));
    const cust = splitName(customerName).map(soundKey).filter(Boolean);
    if (!h || !cust.length || !h.startsWith(cust[0])) return 0;
    return cust.filter(k => h.includes(k)).length / cust.length;
}

// candidates: [{ id, name, total, sentScreenshot }] already filtered to open InstaPay orders.
// Returns { decision: "confirm" | "ask", order?, reason, scored }.
export function pickOrder(credit, candidates) {
    const sameAmount = candidates.filter(c => toAmount(c.total) === credit.amount);
    if (!sameAmount.length) return { decision: "ask", reason: "no_order_with_amount", scored: [] };

    const scored = sameAmount.map(c => {
        const name = Math.max(nameScore(credit.name, c.name), handleScore(credit.handle, c.name));
        const score = (c.sentScreenshot ? 2 : 0) + name;
        return { ...c, nameMatch: name, score };
    }).sort((a, b) => b.score - a.score);

    const [top, second] = scored;
    if (top.score === 0) return { decision: "ask", reason: "no_signal", scored };
    if (second && second.score === top.score) return { decision: "ask", reason: "tie", scored };
    return { decision: "confirm", order: top, reason: top.sentScreenshot ? "screenshot" : "name", scored };
}
