
const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");
const twilio = require("twilio");
const bodyParser = require('body-parser');
const whapi = require("@api/whapi")

const app = express();
const threadByUser = {}; // Store thread IDs by user

const assistantIdToUse = "asst_sNgyGhewpgejveQbTsigaUGw"; // Replace with your assistant ID
const modelToUse = "gpt-4o-mini"; // Specify the model you want to use
const twilioAccountSid = 'AC5ca4c3a45023fa5a0976964cd381c6f2';  // Replace with your Twilio Account SID
const twilioAuthToken = 'f092d1a21223aab157fd440978e85c55' //'MBJ4DQmSicZYLwR2FOXdkuBuAlBU1s9V';    // Replace with your Twilio Auth Token
const twilioWhatsAppNumber = 'whatsapp:+14155238886';
const whapiToken = 'jcTb8bNFHaWZCv2wQphc7FKpudk37q1B'
const openAIAPIKey = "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"

const twilioClient = twilio(twilioAccountSid, twilioAuthToken);

const openai = new OpenAI({apiKey : openAIAPIKey});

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
    for (const chunk of messageChunks) {
      
      const pattern = /【\d+†source】/g; // Regex to remove citations from messages
      const messageChunk = chunk.replace(pattern, '');

      whapi.sendMessageText({
        typing_time: 1.5,
        view_once: false,
        body: messageChunk,
        to: userId
      }).then(({ data }) => console.log(data))
        .catch(err => console.error(err));

      /*await twilioClient.messages.create({
        body: chunk,
        from: twilioWhatsAppNumber,
        to: userId,
      }).then(message => console.log("Message SID:", message.sid));*/

    }
    
    if(res){
      res.status(200).send('Message processed');
    }

  } catch (error) {
    console.error("Error:", error);
    res.status(500).json({ error: "Internal server error" });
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
