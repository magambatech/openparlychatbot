// app.js

// ---------------------
// Import Dependencies
// ---------------------
const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");
const whapi = require("@api/whapi");
const asyncLib = require("async");
const dotenv = require("dotenv");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const winston = require("winston");
const admin = require("firebase-admin");
const { v4: uuidv4 } = require("uuid");

// ---------------------
// Load Environment Variables and Service Account
// ---------------------
dotenv.config();
const {
  OPENAI_API_KEY,
  WHAPI_TOKEN,
  ASSISTANT_ID,
  PORT = 3000,
  NODE_ENV,
} = process.env;
const serviceAccount = require("./creds.json");

// ---------------------
// Initialize Firebase Admin SDK
// ---------------------
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: "https://hanzichat-backend-default-rtdb.europe-west1.firebasedatabase.app"
});
const realtimeDb = admin.database();
const firestoreDb = admin.firestore();

// ---------------------
// Initialize OpenAI and WHAPI
// ---------------------
const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
whapi.auth(WHAPI_TOKEN);

// ---------------------
// Initialize Express App
// ---------------------
const app = express();
app.use(helmet());
app.use(cors());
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
    new winston.transports.File({ filename: "error.log", level: "error" }),
    new winston.transports.File({ filename: "combined.log" }),
  ],
});
if (NODE_ENV !== "production") {
  logger.add(new winston.transports.Console({ format: winston.format.simple() }));
}

// ---------------------
// Apply Rate Limiting
// ---------------------
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: "Too many requests, please try again later.",
}));

// ---------------------
// In-memory Structures
// ---------------------
const threadByUser = new Map();
const queuesByUser = new Map();
const USER_INACTIVITY_TIMEOUT = 60 * 60 * 1000; // 1 hour

// Cleanup idle queues
setInterval(() => {
  queuesByUser.forEach((queue, userId) => {
    if (queue.idle()) {
      queuesByUser.delete(userId);
      threadByUser.delete(userId);
      logger.info(`Cleaned up resources for user ${userId}`);
    }
  });
}, USER_INACTIVITY_TIMEOUT);

// ---------------------
// Throttled Firebase Logging Queue
// ---------------------
const firebaseQueue = asyncLib.queue(async (task, cb) => {
  const { phone, recordId, direction, text } = task;
  const timestamp = Date.now();
  try {
    if (direction === "incoming") {
      await realtimeDb.ref(`logs/${phone}/${recordId}/inbound`).set({ text, timestamp });
      await firestoreDb
        .collection("logs").doc(phone)
        .collection("messages").doc(recordId)
        .set({ inbound: { text, timestamp } }, { merge: true });
    } else {
      await realtimeDb.ref(`logs/${phone}/${recordId}/outbound`).set({ text, timestamp });
      await firestoreDb
        .collection("logs").doc(phone)
        .collection("messages").doc(recordId)
        .set({ outbound: { text, timestamp } }, { merge: true });
    }
  } catch (err) {
    logger.error(`Firebase logging error [${phone}/${recordId}]:`, err);
  }
  cb();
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

async function retrieveRun(threadId, runId, timeout = 30000) {
  const start = Date.now();
  while (true) {
    const runData = await openai.beta.threads.runs.retrieve(threadId, runId);
    console.log("RUN STATUS:", runData.status);
console.log(runData);
    if (runData.status === "completed") return;
    if (Date.now() - start > timeout) throw new Error("Run timed out");
    await new Promise(r => setTimeout(r, 300));
  }
}

function getUserQueue(userId) {
  if (!queuesByUser.has(userId)) {
    const q = asyncLib.queue(async (task, cb) => {
      try { await processUserMessage(task.userId, task.userMessage); cb(); }
      catch (e) {
  console.error("FULL ERROR:", e);
  logger.error(e.stack || e.message || JSON.stringify(e));
  cb(e);
}
    }, 1);
    queuesByUser.set(userId, q);
  }
  return queuesByUser.get(userId);
}

// ---------------------
// Core Processing
// ---------------------
async function processUserMessage(userId, userMessage) {
  logger.info(`Processing from ${userId}: ${userMessage}`);
  const recordId = `${Date.now()}-${uuidv4()}`;
  logMessage(userId, recordId, "incoming", userMessage);

  if (!threadByUser.has(userId)) {
    const th = await openai.beta.threads.create();
    threadByUser.set(userId, th.id);
    logger.info(`New thread ${th.id} for ${userId}`);
  }
  const tid = threadByUser.get(userId);

  await openai.beta.threads.messages.create(tid, { role: "user", content: userMessage });
  const run = await openai.beta.threads.runs.create(tid, { assistant_id: ASSISTANT_ID, tools: [{ type: "file_search" }] });
  await retrieveRun(tid, run.id);

  const msgs = await openai.beta.threads.messages.list(tid);
  const assistantText = msgs.data.find(m => m.role === "assistant")?.content?.[0]?.text?.value || "";

  logMessage(userId, recordId, "outgoing", assistantText);

  const chunks = splitMessage(assistantText);
  await Promise.all(chunks.map(chunk =>
    whapi.sendMessageText({ typing_time: 1.5, view_once: false, body: chunk, to: userId })
      .catch(err => logger.error(`Send error to ${userId}:`, err))
  ));

  logger.info(`Response sent to ${userId}`);
}

// ---------------------
// Define Routes
// ---------------------
app.post("/chat", async (req, res) => {
  const { messages } = req.body;
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: "Invalid payload" });
  try {
    const results = await Promise.all(messages.map(m => {
      if (m.from_me) return { status: "ignored" };
      const txt = m.text?.body; const user = m.chat_id.split("@")[0];
      if (!txt || !user) return { status: "skipped" };
      getUserQueue(user).push({ userId: user, userMessage: txt });
      return { status: "queued", user };
    }));
    res.json({ summary: { queued: results.filter(r => r.status === "queued").length }, details: results });
  } catch (err) {
    logger.error("/chat error:", err);
    res.status(500).json({ error: "Internal error" });
  }
});

// Retrieve all message logs
app.get("/messages", async (req, res) => {
  try {
    const snapshot = await realtimeDb.ref("logs").once("value");
    const logs = snapshot.val() || {};
    res.json({ logs });
  } catch (err) {
    logger.error("GET /messages error:", err);
    res.status(500).json({ error: "Failed to retrieve messages" });
  }
});

// Retrieve logs for a specific phone
app.get("/search", async (req, res) => {
  const { phone } = req.query;
  if (!phone) {
    return res.status(400).json({ error: 'Query parameter "phone" is required' });
  }
  try {
    const snapshot = await realtimeDb.ref(`logs/${phone}`).once("value");
    const logs = snapshot.val();
    if (!logs) {
      return res.status(404).json({ error: `No logs found for phone ${phone}` });
    }
    res.json({ phone, logs });
  } catch (err) {
    logger.error(`GET /search error for ${phone}:`, err);
    res.status(500).json({ error: "Failed to retrieve message logs" });
  }
});

// ---------------------
// Start Server
// ---------------------
app.listen(PORT, () => logger.info(`Server listening on port ${PORT}`));
