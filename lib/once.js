// Makes sure one event is handled once, even when the sender repeats it.
// Each event gets a doc in "webhookEvents" with the event id as its key.
import db from "../firebaseAdmin.js";

const STALE_MS = 2 * 60e3; // the server stopped half way: let a repeat take over

// Returns "new" (go ahead), "done" (skip) or "busy" (another copy is running).
export async function claimEvent(id) {
    const ref = db.collection("webhookEvents").doc(String(id).replace(/\//g, "_"));
    const state = await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        if (doc.exists) {
            const { status, started_ms } = doc.data();
            if (status === "done") return "done";
            if (Date.now() - started_ms < STALE_MS) return "busy";
        }
        tx.set(ref, { status: "processing", started_ms: Date.now() });
        return "new";
    });
    return { state, finish: () => ref.set({ status: "done", finished_at: new Date() }, { merge: true }) };
}
