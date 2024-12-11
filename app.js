
const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");
const bodyParser = require('body-parser');
const whapi = require("@api/whapi")

const threadByUser = {}; // Store thread IDs by user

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


function splitMessage(message, chunkSize = 1550) {
  const chunks = [];
  let currentChunk = "";

  // Split the message by newlines first
  const lines = message.split("\n");

  for (const line of lines) {
    // Check if the current line fits into the current chunk
    if ((currentChunk + line).length > chunkSize) {
      chunks.push(currentChunk.trim()); // Push the current chunk
      currentChunk = ""; // Start a new chunk
    }

    // If the line itself is too long, split it further
    if (line.length > chunkSize) {
      const subChunks = splitByLength(line, chunkSize); // Helper function to split long lines
      if (currentChunk) {
        chunks.push(currentChunk.trim());
        currentChunk = "";
      }
      chunks.push(...subChunks);
    } else {
      currentChunk += line + "\n";
    }
  }

  // Push any remaining content
  if (currentChunk.trim()) {
    chunks.push(currentChunk.trim());
  }

  return chunks;
}

// Helper function to split long lines into smaller chunks
function splitByLength(text, length) {
  const subChunks = [];
  let start = 0;

  while (start < text.length) {
    subChunks.push(text.substring(start, start + length));
    start += length;
  }

  return subChunks;
}


// Function to process the user's message
async function processUserMessage(userId, userMessage, res) {
  // Check if user has an existing thread; if not, create a new one
  if (!threadByUser[userId]) {
    try {
      const myThread = await openai.beta.threads.create();
      threadByUser[userId] = myThread.id; // Store the thread ID for this user
    } catch (error) {
      console.error("Error creating thread:", error);
      res.status(500).json({ error: "Internal server error" });
      return;
    }
  }

  try {
    // Add the user's message to the thread
    const myThreadMessage = await openai.beta.threads.messages.create(
      threadByUser[userId], // Use the stored thread ID for this user
      {
        role: "user",
        content: userMessage,
      }
    );

    // Run the assistant
    const myRun = await openai.beta.threads.runs.create(
      threadByUser[userId], // Use the stored thread ID for this user
      {
        assistant_id: assistantIdToUse,
        tools: [{ type: "file_search" }], // Add any tools here
      }
    );

    // Function to retrieve run status until it is completed
    const retrieveRun = async () => {
      let keepRetrievingRun;

      while (myRun.status !== "completed") {
        keepRetrievingRun = await openai.beta.threads.runs.retrieve(
          threadByUser[userId],
          myRun.id
        );

        console.log(`Run status: ${keepRetrievingRun.status}`);
        if (keepRetrievingRun.status === "completed") break;
      }
    };

    await retrieveRun(); // Wait for the run to complete

    // Retrieve the assistant's response
    const allMessages = await openai.beta.threads.messages.list(
      threadByUser[userId]
    );

    let messageChunk = ""

    // Get the assistant's response
    const assistantMessage = allMessages.data[0].content[0].text.value;

    // Split the assistant's response into chunks of 1600 characters
    const messageChunks = splitMessage(assistantMessage);

    // Send each chunk sequentially via Twilio
    for (const messageChunk of messageChunks) {
      
      whapi.sendMessageText({
        typing_time: 1.5,
        view_once: false,
        body: messageChunk,
        to: userId
      }).then(({ data }) => {})
        .catch(err => console.error(err));

    }

    if(res){
      res.status(200).send('Message processed');
    }

  } catch (error) {
    console.error("Error:", error);
    if(res){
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
