// One place that turns a phone number into digits with a country code.
// Numbers with "+", "00" or an obvious country code are kept as they are.
// Everything else is treated as Egyptian (country code 20).
const ARABIC = "٠١٢٣٤٥٦٧٨٩", PERSIAN = "۰۱۲۳۴۵۶۷۸۹";

export function toDigits(raw) {
    return String(raw ?? "")
        .replace(/[٠-٩]/g, (d) => ARABIC.indexOf(d))
        .replace(/[۰-۹]/g, (d) => PERSIAN.indexOf(d))
        .replace(/[^0-9]/g, "");
}

export function phoneDigits(raw) {
    let s = toDigits(raw);
    if (!s) return null;
    const international = String(raw).trim().startsWith("+") || s.startsWith("00");
    s = s.replace(/^00/, "");
    if (s.startsWith("0")) s = "20" + s.replace(/^0+/, "");
    else if (!international) {
        const localMobile = s.length === 10 && s.startsWith("1"); // 10xxxxxxxx, typed without the 0
        if (localMobile || (s.length < 10 && !s.startsWith("20"))) s = "20" + s;
    }
    // +20 010... is a common typo for +20 10...
    return s.replace(/^200+(?=1\d{9}$)/, "20");
}

export function normalizeE164(raw) {
    const digits = phoneDigits(raw);
    return digits ? `+${digits}` : null;
}

// The number to message about a Shopify order: the one on the order itself.
// The customer record comes last, because it can hold an older number.
export function orderPhone(order) {
    const customer = order.customer || {};
    return [
        order.phone,
        order.billing_address?.phone,
        order.shipping_address?.phone,
        customer.phone,
        customer.default_address?.phone,
    ].find((p) => phoneDigits(p)) || null;
}
