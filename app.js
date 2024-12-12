const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");
const whapi = require("@api/whapi");

const assistantIdToUse = "asst_sNgyGhewpgejveQbTsigaUGw"; // Replace with your assistant ID
const whapiToken = 'jcTb8bNFHaWZCv2wQphc7FKpudk37q1B';
const openAIAPIKey = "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"

const openai = new OpenAI({ apiKey: openAIAPIKey });
whapi.auth(whapiToken);

const app = express();
app.use(cors());
app.use(express.json());

// Store thread IDs by user to reduce repeated thread creation
const threadByUser = new Map();

// Helper function to split very long lines into smaller parts
function splitByLength(text, length) {
  const subChunks = [];
  for (let i = 0; i < text.length; i += length) {
    subChunks.push(text.substring(i, i + length));
  }
  return subChunks;
}

// Enhanced message splitter considering newlines and max length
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
      // Split the long line into smaller chunks
      const subChunks = splitByLength(line, chunkSize);
      // If there's something in currentChunk, push it first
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

// Retrieve run status with a short delay to reduce CPU usage under heavy load
async function retrieveRun(threadId, runId) {
  let runStatus;
  do {
    const runData = await openai.beta.threads.runs.retrieve(threadId, runId);
    runStatus = runData.status;
    if (runStatus !== "completed") {
      // Introduce a short delay before re-checking to reduce CPU load
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  } while (runStatus !== "completed");
}

// Process a single user message and respond accordingly
async function processUserMessage(userId, userMessage, res) {
  // Ensure user has a thread
  if (!threadByUser.has(userId)) {
    try {
      const myThread = await openai.beta.threads.create();
      threadByUser.set(userId, myThread.id);
    } catch (error) {
      console.error("Error creating thread:", error);
      if (res) res.status(500).json({ error: "Internal server error" });
      return;
    }
  }

  const threadId = threadByUser.get(userId);

  try {
    // Add user's message to thread
    await openai.beta.threads.messages.create(threadId, { role: "user", content: userMessage });

    // Run the assistant
    const myRun = await openai.beta.threads.runs.create(threadId, {
      assistant_id: assistantIdToUse,
      tools: [{ type: "file_search" }]
    });

    // Wait for assistant run to complete
    await retrieveRun(threadId, myRun.id);

    // Retrieve the assistant's response
    const allMessages = await openai.beta.threads.messages.list(threadId);

    const assistantMessage = allMessages.data[0].content[0].text.value;
    const messageChunks = splitMessage(assistantMessage);

    // Send all chunks concurrently to improve throughput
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

    if (res) {
      res.status(200).send('Message processed');
    }
  } catch (error) {
    console.error("Error processing user message:", error);
    if (res) {
      res.status(500).json({ error: "Internal server error" });
    }
  }
}

app.post('/chat', async (req, res) => {
  const { messages } = req.body;

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "Invalid request: Messages must be a non-empty array" });
  }

  try {
    // Use Promise.all for concurrent processing of messages
    const results = await Promise.all(messages.map(async (message) => {
      if (message.from_me) {
        return { status: "ignored", reason: "Message is from self" };
      }

      const userMessage = message.text?.body;
      const sourceMessageClient = message.chat_id?.split('@')[0];

      if (!userMessage || !sourceMessageClient) {
        return { status: "skipped", reason: "Invalid content or sender" };
      }

      try {
        await processUserMessage(sourceMessageClient, userMessage);
        return { status: "processed", sourceMessageClient };
      } catch (error) {
        console.error("Error processing message:", error);
        return { status: "error", sourceMessageClient, error: error.message };
      }
    }));

    // Summarize results
    const successful = results.filter(r => r.status === "processed").length;
    const errors = results.filter(r => r.status === "error").length;
    const skipped = results.filter(r => r.status === "skipped").length;

    res.json({
      message: "Processing completed",
      summary: { successful, errors, skipped },
      details: results,
    });
  } catch (error) {
    console.error("Unexpected error during message processing:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`SERVER [LISTEN]:: ${PORT}`);
});
