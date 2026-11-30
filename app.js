// app.js

// ---------------------
// Import Dependencies
// ---------------------
const express = require("express");
const cors = require("cors");
const whapi = require("@api/whapi");
const asyncLib = require("async");
const dotenv = require("dotenv");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const winston = require("winston");
const admin = require("firebase-admin");
const { v4: uuidv4 } = require("uuid");
const fs = require("fs");
const { requireBearerToken, verifyWebhook } = require("./lib/security");
const { isValidPhone, normalizeIncomingMessage } = require("./lib/validation");

// ---------------------
// Load Environment Variables and Service Account
// ---------------------
dotenv.config();
const {
  OPENAI_API_KEY,
  OPENAI_MODEL,
  OPENAI_PROMPT_ID,
  OPENAI_INSTRUCTIONS = "You are a helpful assistant that answers questions about Parliament. Use the supplied knowledge base when it is relevant. If the answer is not in the knowledge base, say that you do not know rather than inventing an answer.",
  OPENAI_VECTOR_STORE_IDS = "",
  OPENAI_BASE_URL = "https://api.openai.com/v1",
  WHAPI_TOKEN,
  ANALYTICS_API_TOKEN,
  WEBHOOK_SECRET,
  FIREBASE_SERVICE_ACCOUNT_JSON,
  FIREBASE_SERVICE_ACCOUNT_PATH,
  FIREBASE_DATABASE_URL = "https://hanzichat-backend-default-rtdb.europe-west1.firebasedatabase.app",
  CORS_ORIGINS = "",
  PORT = 3000,
  NODE_ENV,
} = process.env;

function loadServiceAccount() {
  if (FIREBASE_SERVICE_ACCOUNT_JSON) return JSON.parse(FIREBASE_SERVICE_ACCOUNT_JSON);
  const credentialPath = FIREBASE_SERVICE_ACCOUNT_PATH || "./creds.json";
  if (!fs.existsSync(credentialPath)) {
    throw new Error("Set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_PATH");
  }
  return JSON.parse(fs.readFileSync(credentialPath, "utf8"));
}

const serviceAccount = loadServiceAccount();

const vectorStoreIds = OPENAI_VECTOR_STORE_IDS
  .split(",")
  .map(id => id.trim())
  .filter(Boolean);

if (!OPENAI_API_KEY) {
  throw new Error("OPENAI_API_KEY is required");
}
if (!WHAPI_TOKEN) throw new Error("WHAPI_TOKEN is required");
if (NODE_ENV === "production" && !ANALYTICS_API_TOKEN) {
  throw new Error("ANALYTICS_API_TOKEN is required in production");
}
if (!OPENAI_PROMPT_ID && !OPENAI_MODEL) {
  throw new Error("Set OPENAI_PROMPT_ID or OPENAI_MODEL");
}
if (!OPENAI_PROMPT_ID && vectorStoreIds.length === 0) {
  throw new Error("OPENAI_VECTOR_STORE_IDS is required when OPENAI_PROMPT_ID is not set");
}

// ---------------------
// Initialize Firebase Admin SDK
// ---------------------
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: FIREBASE_DATABASE_URL,
});
const realtimeDb = admin.database();

// ---------------------
// Initialize WHAPI
// ---------------------
whapi.auth(WHAPI_TOKEN);

// ---------------------
// Initialize Express App
// ---------------------
const app = express();
app.set("trust proxy", 1);
app.use(helmet());
const allowedOrigins = CORS_ORIGINS.split(",").map(origin => origin.trim()).filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin not allowed"));
  },
}));
app.use(express.json({ limit: "1mb" }));

// ---------------------
// Initialize Logging with Winston
// ---------------------
const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console(),
  ],
});

// ---------------------
// Apply Rate Limiting
// ---------------------
const webhookLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 2000,
  standardHeaders: true,
  legacyHeaders: false,
});
const analyticsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
});

// ---------------------
// In-memory Structures
// ---------------------
const conversationByUser = new Map();
const queuesByUser = new Map();
const USER_INACTIVITY_TIMEOUT = 60 * 60 * 1000; // 1 hour

// Cleanup idle queues
setInterval(() => {
  queuesByUser.forEach((queue, userId) => {
    if (queue.idle()) {
      queuesByUser.delete(userId);
      conversationByUser.delete(userId);
      logger.info(`Cleaned up resources for user ${userId}`);
    }
  });
}, USER_INACTIVITY_TIMEOUT);

// ---------------------
// Throttled Firebase Logging Queue
// ---------------------
async function retry(operation, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try { return await operation(); }
    catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, 200 * (2 ** (attempt - 1))));
    }
  }
  throw lastError;
}

const firebaseQueue = asyncLib.queue(async task => {
  const { phone, recordId, direction, text } = task;
  const timestamp = Date.now();
  try {
    const messageType = direction === "incoming" ? "inbound" : "outbound";
    await retry(() => realtimeDb.ref(`logs/${phone}/${recordId}/${messageType}`).set({ text, timestamp }));
  } catch (err) {
    logger.error("Firebase logging failed", { recordId, error: err.message });
  }
}, 5);

function logMessage(phone, recordId, direction, text) {
  firebaseQueue.push({ phone, recordId, direction, text });
}

// ---------------------
// Utility Functions
// ---------------------
function splitByLength(text, len) {
  const parts = [];
  for (let i = 0; i < text.length; i += len) parts.push(text.slice(i, i + len));
  return parts;
}

function splitMessage(msg, max = 1550) {
  const lines = msg.replace(/\【.*?\】/g, "").split("\n");
  const chunks = [];
  let cur = "";
  for (const line of lines) {
    if (cur.length + line.length > max) { chunks.push(cur.trim()); cur = ""; }
    if (line.length > max) { chunks.push(...splitByLength(line, max)); }
    else cur += line + "\n";
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

async function openaiRequest(path, body) {
  const response = await fetch(`${OPENAI_BASE_URL}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });

  const raw = await response.text();
  let payload;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = { raw };
  }

  if (!response.ok) {
    const message = payload?.error?.message || payload?.raw || `HTTP ${response.status}`;
    throw new Error(`OpenAI request failed (${response.status}): ${message}`);
  }

  return payload;
}

async function getOrCreateConversationId(userId) {
  if (conversationByUser.has(userId)) {
    return conversationByUser.get(userId);
  }

  const conversationPromise = (async () => {
    // Keep all chatbot state beneath the existing logs node. `_meta` is ignored
    // by the analytics flattener because it has no inbound/outbound messages.
    const ref = realtimeDb.ref(`logs/${userId}/_meta/openaiConversation`);
    const snapshot = await ref.once("value");
    const stored = snapshot.val();
    if (stored?.conversationId) return stored.conversationId;

    // Preserve continuity for users whose conversation ID was written by the
    // first Responses API migration. Copy it into logs without deleting data.
    const legacySnapshot = await realtimeDb.ref(`openaiConversations/${userId}`).once("value");
    const legacy = legacySnapshot.val();
    if (legacy?.conversationId) {
      await ref.set({ conversationId: legacy.conversationId, updatedAt: Date.now() });
      logger.info("Migrated OpenAI conversation state into logs", { userId });
      return legacy.conversationId;
    }

    const conversation = await openaiRequest("/conversations", {});
    if (!conversation.id) throw new Error("OpenAI did not return a conversation ID");

    await ref.set({ conversationId: conversation.id, updatedAt: Date.now() });
    logger.info("Created OpenAI conversation", { conversationId: conversation.id });
    return conversation.id;
  })().catch(err => {
    conversationByUser.delete(userId);
    throw err;
  });

  conversationByUser.set(userId, conversationPromise);
  return conversationPromise;
}

function extractResponseText(response) {
  if (typeof response.output_text === "string" && response.output_text.trim()) {
    return response.output_text.trim();
  }

  return (response.output || [])
    .filter(item => item.type === "message" && item.role === "assistant")
    .flatMap(item => item.content || [])
    .filter(content => content.type === "output_text" && typeof content.text === "string")
    .map(content => content.text)
    .join("\n")
    .trim();
}

function getUserQueue(userId) {
  if (!queuesByUser.has(userId)) {
    const q = asyncLib.queue(async task => {
      try { await processUserMessage(task.userId, task.userMessage); }
      catch (e) {
        logger.error("Message processing failed", { error: e.stack || e.message });
        throw e;
      }
    }, 1);
    q.error(error => logger.error("Queued message failed", { error: error.message }));
    queuesByUser.set(userId, q);
  }
  return queuesByUser.get(userId);
}

// ---------------------
// Core Processing
// ---------------------
async function processUserMessage(userId, userMessage) {
  logger.info("Processing inbound message", { messageLength: userMessage.length });
  const recordId = `${Date.now()}-${uuidv4()}`;
  logMessage(userId, recordId, "incoming", userMessage);

  const conversationId = await getOrCreateConversationId(userId);
  const request = {
    conversation: conversationId,
    input: [{ role: "user", content: userMessage }],
  };

  if (OPENAI_PROMPT_ID) {
    request.prompt = { id: OPENAI_PROMPT_ID };
  } else {
    request.model = OPENAI_MODEL;
    request.instructions = OPENAI_INSTRUCTIONS;
  }

  if (vectorStoreIds.length > 0) {
    request.tools = [{ type: "file_search", vector_store_ids: vectorStoreIds }];
  }

  const response = await openaiRequest("/responses", request);
  const assistantText = extractResponseText(response);
  if (!assistantText) throw new Error("OpenAI returned no assistant text");

  logMessage(userId, recordId, "outgoing", assistantText);

  const chunks = splitMessage(assistantText);
  for (const chunk of chunks) {
    await whapi.sendMessageText({ typing_time: 1.5, view_once: false, body: chunk, to: userId });
  }

  logger.info("Response sent", { chunkCount: chunks.length });
}

// ---------------------
// Define Routes
// ---------------------
app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "parlybotbackend" });
});

app.post("/chat", webhookLimiter, verifyWebhook(WEBHOOK_SECRET), async (req, res) => {
  const { messages } = req.body;
  if (!Array.isArray(messages) || !messages.length || messages.length > 100) {
    return res.status(400).json({ error: "Invalid payload" });
  }
  try {
    const results = await Promise.all(messages.map(m => {
      if (m.from_me) return { status: "ignored" };
      const normalized = normalizeIncomingMessage(m);
      if (!normalized) return { status: "skipped" };
      getUserQueue(normalized.userId).push(normalized);
      return { status: "queued" };
    }));
    res.json({ summary: { queued: results.filter(r => r.status === "queued").length }, details: results });
  } catch (err) {
    logger.error("POST /chat failed", { error: err.message });
    res.status(500).json({ error: "Internal error" });
  }
});

// Retrieve all message logs
app.get("/messages", analyticsLimiter, requireBearerToken(ANALYTICS_API_TOKEN), async (req, res) => {
  try {
    const snapshot = await realtimeDb.ref("logs").once("value");
    const logs = snapshot.val() || {};
    res.json({ logs });
  } catch (err) {
    logger.error("GET /messages failed", { error: err.message });
    res.status(500).json({ error: "Failed to retrieve messages" });
  }
});

// Retrieve logs for a specific phone
app.get("/search", analyticsLimiter, requireBearerToken(ANALYTICS_API_TOKEN), async (req, res) => {
  const { phone } = req.query;
  if (!isValidPhone(phone)) {
    return res.status(400).json({ error: 'Query parameter "phone" must contain 6 to 20 digits' });
  }
  try {
    const snapshot = await realtimeDb.ref(`logs/${phone}`).once("value");
    const logs = snapshot.val();
    if (!logs) {
      return res.status(404).json({ error: `No logs found for phone ${phone}` });
    }
    res.json({ phone, logs });
  } catch (err) {
    logger.error("GET /search failed", { error: err.message });
    res.status(500).json({ error: "Failed to retrieve message logs" });
  }
});

// ---------------------
// Start Server
// ---------------------
app.listen(PORT, () => logger.info(`Server listening on port ${PORT}`));
