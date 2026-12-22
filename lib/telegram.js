// Pings the team on Telegram. Plain text on purpose: with HTML parsing on,
// Telegram refuses any message where a customer typed "<" or "&".
// Never throws, so a Telegram problem can't stop an order.
const DASHBOARD = "https://lazybut-wa-dashboard.vercel.app/dashboard";

export async function alertTeam(text) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const ids = (process.env.TELEGRAM_CHAT_ID || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!token || !ids.length) return;
    await Promise.all(ids.map(async (chat_id) => {
        try {
            const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ chat_id, text: `${text}\n\nDashboard: ${DASHBOARD}` }),
            });
            if (!res.ok) console.warn(`⚠️ Telegram refused a message: ${res.status}`);
        } catch (e) {
            console.warn("⚠️ Telegram failed:", e.message);
        }
    }));
}
