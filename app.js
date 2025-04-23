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
// Load Environment Variables
// ---------------------
dotenv.config();
const {
  OPENAI_API_KEY,
  WHAPI_TOKEN,
  ASSISTANT_ID,
  PORT = 3000,
  NODE_ENV,
} = process.env;

// ---------------------
// Initialize Firebase Admin SDK
// ---------------------
const serviceAccount = require("./creds.json");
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
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100,
  message: "Too many requests from this IP, please try again after 15 minutes.",
});
app.use(limiter);

// ---------------------
// Initialize Data Structures
// ---------------------
const threadByUser = new Map();
const queuesByUser = new Map();
const USER_INACTIVITY_TIMEOUT = 60 * 60 * 1000; // 1 hour

// Periodic cleanup of idle user queues
setInterval(() => {
  for (const [userId, queue] of queuesByUser.entries()) {
    if (queue.idle()) {
      queuesByUser.delete(userId);
      threadByUser.delete(userId);
      logger.info(`Cleaned up queue and thread for user ${userId} due to inactivity.`);
    }
  }
}, USER_INACTIVITY_TIMEOUT);

// ---------------------
// Firebase write-throttling queue for grouped logs
// ---------------------
const firebaseQueue = asyncLib.queue(async (task, cb) => {
  const { phone, recordId, direction, text } = task;
  const timestamp = Date.now();

  try {
    if (direction === "incoming") {
      // Realtime: set inbound node
      await realtimeDb.ref(`logs/${phone}/${recordId}/inbound`).set({ text, timestamp });
      // Firestore: create or merge doc with inbound
      const docRef = firestoreDb.collection("logs").doc(phone)
        .collection("messages").doc(recordId);
      await docRef.set({ inbound: { text, timestamp } }, { merge: true });
    } else {
      // Realtime: set outbound node (overwrite or initial)
      await realtimeDb.ref(`logs/${phone}/${recordId}/outbound`).set({ text, timestamp });
      // Firestore: set outbound field
      const docRef = firestoreDb.collection("logs").doc(phone)
        .collection("messages").doc(recordId);
      await docRef.set({ outbound: { text, timestamp } }, { merge: true });
    }
  } catch (err) {
    logger.error(`Firebase logging error for ${phone}/${recordId}:`, err);
  }
  cb();
}, 5);

/**
 * Enqueue a grouped message log task
 * @param {string} phone - source phone number
 * @param {string} recordId - unique record key timestamp-uuid
 * @param {"incoming"|"outgoing"} direction
 * @param {string} text - message content
 */
function logMessage(phone, recordId, direction, text) {
  firebaseQueue.push({ phone, recordId, direction, text });
}

// ---------------------
// Utility Functions
// ---------------------
function splitByLength(text, length) {
  const subChunks = [];
  for (let i = 0; i < text.length; i += length) {
    subChunks.push(text.substring(i, i + length));
  }
  return subChunks;
}

function splitMessage(message, chunkSize = 1550) {
  const chunks = [];
  const lines = message.replace(/\【.*?\】/g, "").split("\n");
  let currentChunk = "";

  for (const line of lines) {
    if (currentChunk.length + line.length > chunkSize) {
      if (currentChunk.trim()) {
        chunks.push(currentChunk.trim());
        currentChunk = "";
      }
    }
    if (line.length > chunkSize) {
      if (currentChunk.trim()) {
        chunks.push(currentChunk.trim());
        currentChunk = "";
      }
      chunks.push(...splitByLength(line, chunkSize));
    } else {
      currentChunk += line + "\n";
    }
  }
  if (currentChunk.trim()) chunks.push(currentChunk.trim());
  return chunks;
}

async function retrieveRun(threadId, runId, timeout = 30000) {
  const start = Date.now();
  while (true) {
    const runData = await openai.beta.threads.runs.retrieve(threadId, runId);
    if (runData.status === "completed") break;
    if (Date.now() - start > timeout) throw new Error("Run timed out.");
    await new Promise(r => setTimeout(r, 300));
  }
}

function getUserQueue(userId) {
  if (!queuesByUser.has(userId)) {
    const queue = asyncLib.queue(async (task, cb) => {
      try {
        await processUserMessage(task.userId, task.userMessage);
        cb();
      } catch (err) {
        logger.error(`Error processing message for user ${task.userId}: ${err.message}`, { stack: err.stack });
        cb(err);
      }
    }, 1);
    queuesByUser.set(userId, queue);
    logger.info(`Created queue for user ${userId}`);
  }
  return queuesByUser.get(userId);
}

// ---------------------
// Process a single user message
// ---------------------
async function processUserMessage(userId, userMessage) {
  logger.info(`Processing message from user ${userId}: "${userMessage}"`);

  // Generate a stable record key per conversation
  const recordId = `${Date.now()}-${uuidv4()}`;

  // Log incoming
  logMessage(userId, recordId, "incoming", userMessage);

  // Thread creation or retrieval
  if (!threadByUser.has(userId)) {
    const thread = await openai.beta.threads.create();
    threadByUser.set(userId, thread.id);
    logger.info(`Created new thread ${thread.id} for user ${userId}`);
  }
  const threadId = threadByUser.get(userId);

  // Send user message to thread
  await openai.beta.threads.messages.create(threadId, { role: "user", content: userMessage });

  // Create and run assistant
  const run = await openai.beta.threads.runs.create(threadId, { assistant_id: ASSISTANT_ID, tools: [{ type: "file_search" }] });
  await retrieveRun(threadId, run.id);

  // Retrieve assistant response
  const allMsgs = await openai.beta.threads.messages.list(threadId);
  const assistantMessage = allMsgs.data.find(m => m.role === "assistant")?.content?.[0]?.text?.value || "No response.";
  // Combine all chunks into full response
  const fullResponse = assistantMessage;

  // Log outbound once as full message
  logMessage(userId, recordId, "outgoing", fullResponse);

  // Split for sending but not for logging
  const messageChunks = splitMessage(fullResponse);

  // Send responses via WhatsApp API
  await Promise.all(
    messageChunks.map(chunk =>
      whapi.sendMessageText({ typing_time: 1.5, view_once: false, body: chunk, to: userId })
        .catch(err => logger.error(`Send error to ${userId}: ${err.message}`, { stack: err.stack }))
    )
  );

  logger.info(`Sent response to user ${userId}`);
}

// ---------------------
// Define Routes
// ---------------------
app.post("/chat", async (req, res) => {
  const { messages } = req.body;
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: "Invalid request" });

  try {
    const results = await Promise.all(messages.map(async msg => {
      if (msg.from_me) return { status: "ignored" };
      const text = msg.text?.body;
      const user = msg.chat_id.split("@")[0];
      if (!text || !user) return { status: "skipped" };
      getUserQueue(user).push({ userId: user, userMessage: text });
      return { status: "queued", user };
    }));

    res.json({ summary: { queued: results.filter(r => r.status==="queued").length }, details: results });
  } catch (err) {
    logger.error(`POST /chat error: ${err.message}`, { stack: err.stack });
    res.status(500).json({ error: "Internal error" });
  }
});

// ---------------------
// Start the Server
// ---------------------
app.listen(PORT, () => logger.info(`Server listening on port ${PORT}`));
