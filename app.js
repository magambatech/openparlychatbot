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
// Use built-in JSON parser (instead of body-parser)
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

// Log to console when not in production
if (NODE_ENV !== "production") {
  logger.add(
    new winston.transports.Console({
      format: winston.format.simple(),
    })
  );
}

// ---------------------
// Apply Rate Limiting
// ---------------------
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  message:
    "Too many requests from this IP, please try again after 15 minutes.",
});
app.use(limiter);

// ---------------------
// Initialize Data Structures
// ---------------------
const threadByUser = new Map(); // Map to store user-specific thread IDs
const queuesByUser = new Map(); // Map to store user-specific queues
const USER_INACTIVITY_TIMEOUT = 60 * 60 * 1000; // 1 hour

// Instead of setting a timeout per user, use a single periodic cleanup.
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
// Utility Functions
// ---------------------

/**
 * Splits a string into sub-chunks of specified length.
 * @param {string} text - The text to split.
 * @param {number} length - The maximum length of each sub-chunk.
 * @returns {Array<string>} - Array of sub-chunks.
 */
function splitByLength(text, length) {
  const subChunks = [];
  for (let i = 0; i < text.length; i += length) {
    subChunks.push(text.substring(i, i + length));
  }
  return subChunks;
}

/**
 * Splits a message into chunks, ensuring each chunk does not exceed the specified size.
 * @param {string} message - The message to split.
 * @param {number} chunkSize - The maximum size of each chunk.
 * @returns {Array<string>} - Array of message chunks.
 */
function splitMessage(message, chunkSize = 1550) {
  const chunks = [];
  const lines = message.replace(/\【.*?】/g, "").split("\n");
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

/**
 * Polls the status of a run until it's completed or times out.
 * @param {string} threadId - The ID of the thread.
 * @param {string} runId - The ID of the run.
 * @param {number} timeout - Maximum time to wait in milliseconds.
 * @throws Will throw an error if the run times out.
 */
async function retrieveRun(threadId, runId, timeout = 30000) {
  const startTime = Date.now();
  while (true) {
    const runData = await openai.beta.threads.runs.retrieve(threadId, runId);
    if (runData.status === "completed") break;
    if (Date.now() - startTime > timeout) {
      throw new Error("Run timed out.");
    }
    // Delay to prevent tight polling
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/**
 * Retrieves or creates a queue for a specific user.
 * @param {string} userId - The unique identifier for the user.
 * @returns {asyncLib.queue} - The queue associated with the user.
 */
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
    }, 1); // Concurrency: 1
    queuesByUser.set(userId, queue);
    logger.info(`Created queue for user ${userId}`);
  }
  return queuesByUser.get(userId);
}

/**
 * Processes a single user message.
 * @param {string} userId - The unique identifier for the user.
 * @param {string} userMessage - The message sent by the user.
 */
async function processUserMessage(userId, userMessage) {
  try {
    logger.info(`Processing message from user ${userId}: "${userMessage}"`);

    // Create a thread for the user if one does not exist.
    if (!threadByUser.has(userId)) {
      const myThread = await openai.beta.threads.create();
      threadByUser.set(userId, myThread.id);
      logger.info(`Created new thread ${myThread.id} for user ${userId}`);
    }

    const threadId = threadByUser.get(userId);

    // Add the user's message to the thread.
    await openai.beta.threads.messages.create(threadId, { role: "user", content: userMessage });
    logger.info(`Added user message to thread ${threadId}`);

    // Create and run the assistant.
    const myRun = await openai.beta.threads.runs.create(threadId, {
      assistant_id: ASSISTANT_ID,
      tools: [{ type: "file_search" }],
    });
    logger.info(`Created run ${myRun.id} for thread ${threadId}`);

    // Wait for the assistant run to complete.
    await retrieveRun(threadId, myRun.id);
    logger.info(`Run ${myRun.id} completed for thread ${threadId}`);

    // Retrieve the assistant's response.
    const allMessages = await openai.beta.threads.messages.list(threadId);
    const assistantMessage =
      allMessages.data.find((msg) => msg.role === "assistant")?.content?.[0]?.text?.value ||
      "No response found.";
    const messageChunks = splitMessage(assistantMessage);

    // Send all message chunks concurrently.
    await Promise.all(
      messageChunks.map((chunk) =>
        whapi
          .sendMessageText({
            typing_time: 1.5,
            view_once: false,
            body: chunk,
            to: userId,
          })
          .catch((err) => {
            logger.error(`Send message error to user ${userId}: ${err.message}`, { stack: err.stack });
          })
      )
    );

    logger.info(`Sent response to user ${userId}`);
  } catch (error) {
    logger.error(`Error processing user message for user ${userId}: ${error.message}`, { stack: error.stack });
  }
}

// ---------------------
// Define Routes
// ---------------------

/**
 * POST /chat
 * Receives an array of messages and processes them.
 *
 * Expected JSON Body:
 * {
 *   "messages": [
 *     {
 *       "from_me": false,
 *       "text": { "body": "Hello!" },
 *       "chat_id": "user123@chat.whatsapp.com"
 *     },
 *     // ... more messages
 *   ]
 * }
 */
app.post("/chat", async (req, res) => {
  const { messages } = req.body;

  // Validate request body.
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "Invalid request: Messages must be a non-empty array" });
  }

  // Validate each message.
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
    // Process all messages concurrently.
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

    // Summarize processing results.
    const summary = {
      successful: results.filter((r) => r.status === "queued").length,
      errors: results.filter((r) => r.status === "error").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      ignored: results.filter((r) => r.status === "ignored").length,
    };

    res.json({
      message: "Processing enqueued",
      summary,
      details: results,
    });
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