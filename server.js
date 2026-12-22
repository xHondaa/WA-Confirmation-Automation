import express from "express";
import cors from "cors";

// Import existing handlers (default exports)
import whatsappWebhook from "./api/whatsappWebhook.js";
import whatsappStatusWebhook from "./api/whatsappStatusWebhook.js";
import shopifyWebhook from "./api/shopifyWebhook.js";
import sendTextMessage from "./api/sendTextMessage.js";
import sendTemplate from "./api/sendTemplate.js";
import instapayCredit from "./api/instapayCredit.js";
import { auth } from "./firebaseAdmin.js";
import { makeRequireTeam } from "./lib/requireTeam.js";
import { keepRawBody, requireSignature } from "./lib/verifyWebhook.js";

const app = express();
const requireTeam = makeRequireTeam((token) => auth.verifyIdToken(token));

const fromMeta = requireSignature("meta");
const fromShopify = requireSignature("shopify");

app.use(cors());
app.use(express.json({ limit: "5mb", verify: keepRawBody }));

// Routes
app.get("/api/whatsappWebhook", (req, res) => whatsappWebhook(req, res)); // GET verification (hub.challenge)
app.post("/api/whatsappWebhook", fromMeta, (req, res) => whatsappWebhook(req, res));
app.get("/api/whatsappStatusWebhook", (req, res) => whatsappStatusWebhook(req, res)); // GET verification
app.post("/api/whatsappStatusWebhook", fromMeta, (req, res) => whatsappStatusWebhook(req, res)); // Status updates
app.post("/api/shopifyWebhook", fromShopify, (req, res) => shopifyWebhook(req, res));
// Sending from the dashboard: signed-in team members only
app.post("/api/sendTextMessage", requireTeam, (req, res) => sendTextMessage(req, res));
app.post("/api/send-template", requireTeam, (req, res) => sendTemplate(req, res));
app.post("/api/instapayCredit", (req, res) => instapayCredit(req, res)); // iPhone Shortcut: bank SMS -> auto confirm InstaPay

// Health check
app.get("/healthz", (_req, res) => res.status(200).send("ok"));

// Error handler - suppress "request aborted" errors (Shopify timeout during cold start)
app.use((err, req, res, next) => {
  if (err.type === 'request.aborted') {
    console.log('ℹ️ Request aborted by client (likely Shopify timeout) - processing continues in background');
    return;
  }
  console.error('Server error:', err);
  if (!res.headersSent) {
    res.status(500).send('Internal Server Error');
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Server listening on port ${port}`);
});

