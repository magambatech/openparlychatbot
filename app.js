
const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");
const bodyParser = require('body-parser');
const whapi = require("@api/whapi")

const threadByUser = new Map();
const CACHE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

const assistantIdToUse = "asst_sNgyGhewpgejveQbTsigaUGw"; // Replace with your assistant ID
const whapiToken = 'jcTb8bNFHaWZCv2wQphc7FKpudk37q1B'
const openAIAPIKey = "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"

const openai = new OpenAI({apiKey : openAIAPIKey});
const app = express();

whapi.auth(whapiToken)
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(express.json());


// Function to split a long message into chunks
function splitMessage(message, chunkSize = 1550) {
  const chunks = [];
  for (let i = 0; i < message.length; i += chunkSize) {
    chunks.push(message.substring(i, i + chunkSize));
  }
  return chunks;
}

// Utility function to cache thread IDs
const cacheThread = (userId, threadId) => {
  threadByUser.set(userId, threadId);
  setTimeout(() => threadByUser.delete(userId), CACHE_TIMEOUT_MS);
};

// Utility function for exponential backoff polling
const retrieveRunWithBackoff = async (userId, runId, retryDelay = 1000) => {
  while (true) {
    const runStatus = await openai.beta.threads.runs.retrieve(
      threadByUser.get(userId),
      runId
    );

    console.log(`Run status: ${runStatus.status}`);
    if (runStatus.status === "completed") return runStatus;

    // Exponential backoff with a cap
    await new Promise(resolve => setTimeout(resolve, Math.min(retryDelay, 5000)));
    retryDelay *= 2; // Double the delay for the next retry
  }
};

// Function to process the user's message
async function processUserMessage(userId, userMessage, res) {
  try {
    // Ensure thread exists for the user
    if (!threadByUser.has(userId)) {
      const myThread = await openai.beta.threads.create();
      cacheThread(userId, myThread.id);
    }

    const threadId = threadByUser.get(userId);

    // Add the user's message to the thread
    await openai.beta.threads.messages.create(threadId, {
      role: "user",
      content: userMessage,
    });

    // Start the assistant run
    const myRun = await openai.beta.threads.runs.create(threadId, {
      assistant_id: assistantIdToUse,
      tools: [{ type: "file_search" }],
    });

    // Wait for the assistant run to complete
    await retrieveRunWithBackoff(userId, myRun.id);

    // Retrieve the assistant's response
    const allMessages = await openai.beta.threads.messages.list(threadId);
    const assistantMessage = allMessages.data[0].content[0].text.value;

    // Split the assistant's response into chunks of 1600 characters
    const messageChunks = splitMessage(assistantMessage);

    // Send all message chunks concurrently
    await Promise.all(
      messageChunks.map(chunk =>
        whapi
          .sendMessageText({
            typing_time: 1.5,
            view_once: false,
            body: chunk,
            to: userId,
          })
          .catch(err => console.error("Twilio message error:", err))
      )
    );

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

app.post('/chat', async (req, res) => {
  const messages = req.body.messages;

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "Invalid request: Messages must be a non-empty array" });
  }

  try {
    // Process all messages in parallel using Promise.all
    const results = await Promise.all(
      messages.map(async (message) => {
        if (message.from_me) {
          return { status: "ignored", reason: "Message is from self" };
        }

        const userMessage = message.text?.body; // Use optional chaining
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
      })
    );

    // Summarize the results
    const successful = results.filter(r => r.status === "processed").length;
    const errors = results.filter(r => r.status === "error");
    const skipped = results.filter(r => r.status === "skipped");

    // Send a single response after all processing
    res.json({
      message: "Processing completed",
      summary: { successful, errors: errors.length, skipped: skipped.length },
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
