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
// Firebase write-throttling queue
// ---------------------
const firebaseQueue = asyncLib.queue(async (task, cb) => {
  const { phone, direction, text } = task;
  const timestamp = Date.now();

  // Realtime Database write
  try {
    await realtimeDb.ref(`logs/${phone}`).push({ direction, text, timestamp });
  } catch (err) {
    logger.error("RTDB log error:", err);
  }

  // Firestore batch write
  try {
    const batch = firestoreDb.batch();
    const docRef = firestoreDb
      .collection("logs")
      .doc(phone)
      .collection("messages")
      .doc();
    batch.set(docRef, { direction, text, timestamp });
    await batch.commit();
  } catch (err) {
    logger.error("Firestore log error:", err);
  }

  cb();
}, 5); // concurrency of 5

/**
 * Enqueue a message log task
 * @param {string} phone - source phone number
 * @param {"incoming"|"outgoing"} direction
 * @param {string} text - message content
 */
function logMessage(phone, direction, text) {
  firebaseQueue.push({ phone, direction, text });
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

  if (currentChunk.trim()) {
    chunks.push(currentChunk.trim());
  }

  return chunks;
}

async function retrieveRun(threadId, runId, timeout = 30000) {
  const startTime = Date.now();
  while (true) {
    const runData = await openai.beta.threads.runs.retrieve(threadId, runId);
    if (runData.status === "completed") break;
    if (Date.now() - startTime > timeout) {
      throw new Error("Run timed out.");
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function getUserQueue(userId) {
  if (!queuesByUser.has(userId)) {
    const queue = asyncLib.queue(async (task, callback) => {
      try {
        await processUserMessage(task.userId, task.userMessage);
        callback();
      } catch (err) {
        logger.error(`Error processing message for user ${task.userId}: ${err.message}`, { stack: err.stack });
        callback(err);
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
  logMessage(userId, "incoming", userMessage);

  // Create thread if none exists
  if (!threadByUser.has(userId)) {
    const myThread = await openai.beta.threads.create();
    threadByUser.set(userId, myThread.id);
    logger.info(`Created new thread ${myThread.id} for user ${userId}`);
  }

  const threadId = threadByUser.get(userId);
  await openai.beta.threads.messages.create(threadId, { role: "user", content: userMessage });
  logger.info(`Added user message to thread ${threadId}`);

  const myRun = await openai.beta.threads.runs.create(threadId, {
    assistant_id: ASSISTANT_ID,
    tools: [{ type: "file_search" }],
  });
  logger.info(`Created run ${myRun.id} for thread ${threadId}`);

  await retrieveRun(threadId, myRun.id);
  logger.info(`Run ${myRun.id} completed for thread ${threadId}`);

  const allMessages = await openai.beta.threads.messages.list(threadId);
  const assistantMessage = allMessages.data.find((msg) => msg.role === "assistant")?.content?.[0]?.text?.value ||
    "No response found.";
  const messageChunks = splitMessage(assistantMessage);

  messageChunks.forEach(chunk => logMessage(userId, "outgoing", chunk));

  await Promise.all(
    messageChunks.map((chunk) =>
      whapi
        .sendMessageText({ typing_time: 1.5, view_once: false, body: chunk, to: userId })
        .catch((err) => {
          logger.error(`Send message error to user ${userId}: ${err.message}`, { stack: err.stack });
        })
    )
  );

  logger.info(`Sent response to user ${userId}`);
}

// ---------------------
// Define Routes
// ---------------------
app.post("/chat", async (req, res) => {
  const { messages } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "Invalid request: Messages must be a non-empty array" });
  }

  for (const message of messages) {
    if (
      typeof message.from_me !== "boolean" ||
      typeof message.text !== "object" ||
      typeof message.text.body !== "string" ||
      typeof message.chat_id !== "string"
    ) {
      return res.status(400).json({ error: "Invalid message format." });
    }
  }

  try {
    const results = await Promise.all(
      messages.map(async (message) => {
        if (message.from_me) {
          return { status: "ignored", reason: "Message is from self" };
        }
        const userMessage = message.text.body;
        const sourceMessageClient = message.chat_id.split("@")[0];

        if (!userMessage || !sourceMessageClient) {
          return { status: "skipped", reason: "Invalid content or sender" };
        }

        try {
          const queue = getUserQueue(sourceMessageClient);
          queue.push({ userId: sourceMessageClient, userMessage });
          return { status: "queued", sourceMessageClient };
        } catch (error) {
          logger.error(`Error enqueuing message for user ${sourceMessageClient}: ${error.message}`, { stack: error.stack });
          return { status: "error", sourceMessageClient, error: error.message };
        }
      })
    );

    const summary = {
      successful: results.filter((r) => r.status === "queued").length,
      errors: results.filter((r) => r.status === "error").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      ignored: results.filter((r) => r.status === "ignored").length,
    };

    res.json({ message: "Processing enqueued", summary, details: results });
  } catch (error) {
    logger.error(`Unexpected error during message processing: ${error.message}`, { stack: error.stack });
    res.status(500).json({ error: "Internal server error" });
  }
});

// ---------------------
// Start the Server
// ---------------------
app.listen(PORT, () => {
  logger.info(`SERVER [LISTEN]:: ${PORT}`);
});
