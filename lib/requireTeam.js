// Lets a request through only when it carries the Firebase sign-in token of a
// dashboard user. The dashboard passes on the token of the person who is sending.
//
// Optional: ALLOWED_EMAILS (comma separated) limits this to those people.

function allowedEmails() {
  return (process.env.ALLOWED_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

// verifyIdToken: (token) => Promise<claims>. Passed in so it can be tested.
export function makeRequireTeam(verifyIdToken) {
  return async function requireTeam(req, res, next) {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) return res.status(401).json({ error: "Sign in first" });

    let claims;
    try {
      claims = await verifyIdToken(token);
    } catch (err) {
      console.warn("Rejected a send request:", err.code || err.message);
      return res.status(401).json({ error: "Sign in again" });
    }

    const allowed = allowedEmails();
    if (allowed.length && !allowed.includes(String(claims.email || "").toLowerCase())) {
      return res.status(403).json({ error: "Not allowed" });
    }

    return next();
  };
}
