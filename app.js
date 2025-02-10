// app.js

// ---------------------
// Import Dependencies
// ---------------------
const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");
const bodyParser = require("body-parser");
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

// Access environment variables
const {
  OPENAI_API_KEY,
  WHAPI_TOKEN,
  ASSISTANT_ID,
  PORT = 3000, // Default to 3000 if not specified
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

// Apply security-related HTTP headers
app.use(helmet());

// Apply CORS middleware
app.use(cors());

// Apply body-parser middleware to parse JSON requests
app.use(bodyParser.json({ limit: "1mb" })); // Limit payload size to 1MB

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
    // Log errors to error.log
    new winston.transports.File({ filename: "error.log", level: "error" }),
    // Log all logs to combined.log
    new winston.transports.File({ filename: "combined.log" }),
  ],
});

// If not in production, also log to the console
if (process.env.NODE_ENV !== "production") {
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

// Map to store user-specific threads
const threadByUser = new Map();

// Map to store user-specific queues
const queuesByUser = new Map();

// Inactivity timeout: 1 hour
const USER_INACTIVITY_TIMEOUT = 60 * 60 * 1000; // 1 hour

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
      const subChunks = splitByLength(line, chunkSize);
      if (currentChunk.trim()) {
        chunks.push(currentChunk.trim());
        currentChunk = "";
      }
      chunks.push(...subChunks);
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
  let runStatus;
  const startTime = Date.now();

  do {
    const runData = await openai.beta.threads.runs.retrieve(threadId, runId);
    runStatus = runData.status;

    if (runStatus !== "completed") {
      if (Date.now() - startTime > timeout) {
        throw new Error("Run timed out.");
      }
      // Delay to prevent tight polling
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  } while (runStatus !== "completed");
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
        logger.error(`Error processing message for user ${task.userId}: ${err.message}`);
        callback(err);
      }
    }, 1); // concurrency 1

    queuesByUser.set(userId, queue);
    logger.info(`Created queue for user ${userId}`);

    // Set a timeout to remove the queue after inactivity
    setTimeout(() => {
      const q = queuesByUser.get(userId);
      if (q && q.idle()) {
        queuesByUser.delete(userId);
        threadByUser.delete(userId);
        logger.info(`Cleaned up queue and thread for user ${userId} due to inactivity.`);
      }
    }, USER_INACTIVITY_TIMEOUT);
  }
  return queuesByUser.get(userId);
}

/**
 * Processes a single user message.
 *
 * This version sends a placeholder message (with a long typing_time value)
 * so WhatsApp displays a typing indicator while the assistant processes the response.
 * Once ready, the placeholder message is edited to include the actual response.
 *
 * @param {string} userId - The unique identifier for the user.
 * @param {string} userMessage - The message sent by the user.
 */
async function processUserMessage(userId, userMessage) {
  let placeholderMessage; // Will hold the placeholder message to edit later

  try {
    logger.info(
      `[${new Date().toISOString()}] Processing message from user ${userId}: "${userMessage}"`
    );

    // Ensure the user has an existing thread; create one if not
    if (!threadByUser.has(userId)) {
      try {
        const myThread = await openai.beta.threads.create();
        threadByUser.set(userId, myThread.id);
        logger.info(`Created new thread ${myThread.id} for user ${userId}`);
      } catch (error) {
        logger.error(`Error creating thread for user ${userId}: ${error.message}`);
        return; // Exit to prevent further processing
      }
    }
    const threadId = threadByUser.get(userId);

    // Add the user's message to the thread
    await openai.beta.threads.messages.create(threadId, {
      role: "user",
      content: userMessage,
    });
    logger.info(`Added user message to thread ${threadId}`);

    // Start the assistant run
    const myRun = await openai.beta.threads.runs.create(threadId, {
      assistant_id: ASSISTANT_ID,
      tools: [{ type: "file_search" }],
    });
    logger.info(`Created run ${myRun.id} for thread ${threadId}`);

    // Immediately send a placeholder message to trigger the typing indicator.
    // The high typing_time (e.g., 60 seconds) ensures WhatsApp shows the typing indicator.
    placeholderMessage = await whapi.sendMessageText({
      to: userId,
      body: "", // Empty placeholder body
      typing_time: 180, // Long typing_time to keep the indicator active
      view_once: false,
      no_link_preview: true,
    });
    logger.info(
      `Sent placeholder message to user ${userId} with id ${placeholderMessage.id}`
    );

    // Wait for the assistant run to complete
    await retrieveRun(threadId, myRun.id);
    logger.info(`Run ${myRun.id} completed for thread ${threadId}`);

    // Retrieve the assistant's response
    const allMessages = await openai.beta.threads.messages.list(threadId);
    const assistantMessage =
      allMessages.data.find((msg) => msg.role === "assistant")?.content?.[0]?.text?.value ||
      "No response found.";
    const messageChunks = splitMessage(assistantMessage);

    // Update the placeholder with the assistant's response.
    // If the response spans multiple chunks, edit the placeholder with the first chunk,
    // then send any additional chunks separately.
    if (messageChunks.length > 0) {
      await whapi.sendMessageText({
        to: userId,
        body: messageChunks[0],
        edit: placeholderMessage.id, // Edit the placeholder message
        view_once: false,
        no_link_preview: true,
        typing_time: 0, // Send immediately (no additional typing delay)
      });
      logger.info(`Edited placeholder message for user ${userId} with first chunk`);

      // Send additional chunks, if any, with a short typing delay.
      for (let i = 1; i < messageChunks.length; i++) {
        await whapi.sendMessageText({
          to: userId,
          body: messageChunks[i],
          view_once: false,
          no_link_preview: true,
          typing_time: 1.5,
        });
        logger.info(`Sent additional chunk ${i} for user ${userId}`);
      }
    } else {
      // If no valid assistant response is found, update the placeholder accordingly.
      await whapi.sendMessageText({
        to: userId,
        body: "Sorry, I did not receive a response.",
        edit: placeholderMessage.id,
        view_once: false,
        no_link_preview: true,
        typing_time: 0,
      });
    }

    logger.info(`Sent final response to user ${userId}`);
  } catch (error) {
    logger.error(`Error processing user message for user ${userId}: ${error.message}`);

    // If an error occurs and a placeholder was already sent, update it with an error message.
    if (placeholderMessage) {
      try {
        await whapi.sendMessageText({
          to: userId,
          body: "An error occurred while processing your message. Please try again later.",
          edit: placeholderMessage.id,
          view_once: false,
          no_link_preview: true,
          typing_time: 0,
        });
      } catch (editError) {
        logger.error(
          `Error editing placeholder message for user ${userId}: ${editError.message}`
        );
      }
    }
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

  // Validate request body
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "Invalid request: Messages must be a non-empty array" });
  }

  // Further validation for each message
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
    // Process all messages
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
          logger.error(`Error enqueuing message for user ${sourceMessageClient}: ${error.message}`);
          return { status: "error", sourceMessageClient, error: error.message };
        }
      })
    );

    // Summarize results
    const successful = results.filter((r) => r.status === "queued").length;
    const errors = results.filter((r) => r.status === "error").length;
    const skipped = results.filter((r) => r.status === "skipped").length;
    const ignored = results.filter((r) => r.status === "ignored").length;

    res.json({
      message: "Processing enqueued",
      summary: { successful, errors, skipped, ignored },
      details: results,
    });
  } catch (error) {
    logger.error(`Unexpected error during message processing: ${error.message}`);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ---------------------
// Start the Server
// ---------------------
app.listen(PORT, () => {
  logger.info(`SERVER [LISTEN]:: ${PORT}`);
});
