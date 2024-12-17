const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");
const bodyParser = require('body-parser');
const whapi = require("@api/whapi");
const asyncLib = require('async');
const dotenv = require('dotenv');

dotenv.config();

const assistantIdToUse = process.env.ASSISTANT_ID;
const whapiToken = process.env.WHAPI_TOKEN;
const openAIAPIKey = process.env.OPENAI_API_KEY;
const PORT = process.env.PORT || 3000;

const openai = new OpenAI({ apiKey: openAIAPIKey });
whapi.auth(whapiToken);

const app = express();
app.use(cors());
app.use(bodyParser.json());

const threadByUser = new Map();

// Create a Map to hold queues per user
const queuesByUser = new Map();

// Function to get or create a queue for a user
function getUserQueue(userId) {
  if (!queuesByUser.has(userId)) {
    const q = asyncLib.queue(async (task, callback) => {
      try {
        await processUserMessage(task.userId, task.userMessage, task.res);
        callback();
      } catch (err) {
        console.error(`Error processing message for user ${task.userId}:`, err);
        callback(err);
      }
    }, 1); // concurrency 1
    queuesByUser.set(userId, q);
  }
  return queuesByUser.get(userId);
}

// Utility functions (splitByLength and splitMessage)
function splitByLength(text, length) {
  const subChunks = [];
  for (let i = 0; i < text.length; i += length) {
    subChunks.push(text.substring(i, i + length));
  }
  return subChunks;
}

function splitMessage(message, chunkSize = 1550) {
  const chunks = [];
  const lines = message.replace(/\【.*?】/g, "").split("\n");
  let currentChunk = "";

  for (const line of lines) {
    if ((currentChunk.length + line.length) > chunkSize) {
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

// Function to retrieve run with timeout
async function retrieveRun(threadId, runId, timeout = 30000) { // 30 seconds timeout
  let runStatus;
  const startTime = Date.now();

  do {
    const runData = await openai.beta.threads.runs.retrieve(threadId, runId);
    runStatus = runData.status;

    if (runStatus !== "completed") {
      if (Date.now() - startTime > timeout) {
        throw new Error("Run timed out.");
      }
      // Introduce a short delay to avoid tight polling loops
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  } while (runStatus !== "completed");
}

// Function to process user messages
async function processUserMessage(userId, userMessage, res) {
  try {
    console.log(`[${new Date().toISOString()}] Processing message from user ${userId}`);

    // Ensure user has a thread
    if (!threadByUser.has(userId)) {
      try {
        const myThread = await openai.beta.threads.create();
        threadByUser.set(userId, myThread.id);
        console.log(`Created new thread ${myThread.id} for user ${userId}`);
      } catch (error) {
        console.error("Error creating thread:", error);
        if (res) res.status(500).json({ error: "Internal server error" });
        return;
      }
    }

    const threadId = threadByUser.get(userId);

    // Add user's message to thread
    await openai.beta.threads.messages.create(threadId, { role: "user", content: userMessage });
    console.log(`Added user message to thread ${threadId}`);

    // Run the assistant
    const myRun = await openai.beta.threads.runs.create(threadId, {
      assistant_id: assistantIdToUse,
      tools: [{ type: "file_search" }]
    });
    console.log(`Created run ${myRun.id} for thread ${threadId}`);

    // Wait for assistant run to complete
    await retrieveRun(threadId, myRun.id);
    console.log(`Run ${myRun.id} completed for thread ${threadId}`);

    // Retrieve the assistant's response
    const allMessages = await openai.beta.threads.messages.list(threadId);
    const assistantMessage = allMessages.data.find(msg => msg.role === "assistant")?.content?.[0]?.text?.value || "No response found.";
    const messageChunks = splitMessage(assistantMessage);

    // Send all chunks concurrently
    await Promise.all(
      messageChunks.map(chunk =>
        whapi.sendMessageText({
          typing_time: 1.5,
          view_once: false,
          body: chunk,
          to: userId
        }).catch(err => console.error("Send message error:", err))
      )
    );

    console.log(`Sent response to user ${userId}`);

    if (res) {
      res.status(200).send("Message processed");
    }
  } catch (error) {
    console.error("Error processing user message:", error);
    if (res) {
      res.status(500).json({ error: "Internal server error" });
    }
  }
}

// Chat endpoint
app.post('/chat', async (req, res) => {
  const { messages } = req.body;

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "Invalid request: Messages must be a non-empty array" });
  }

  try {
    // Process all messages
    messages.forEach(message => {
      if (message.from_me) {
        return;
      }

      const userMessage = message.text?.body;
      const sourceMessageClient = message.chat_id?.split('@')[0];

      if (!userMessage || !sourceMessageClient) {
        return;
      }

      const queue = getUserQueue(sourceMessageClient);
      queue.push({ userId: sourceMessageClient, userMessage, res });
    });

    res.json({ message: "Messages are being processed." });
  } catch (error) {
    console.error("Unexpected error during message processing:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`SERVER [LISTEN]:: ${PORT}`);
});
