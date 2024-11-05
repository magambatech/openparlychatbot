const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");
const twilio = require("twilio");

const app = express();

// Twilio setup
const twilioAccountSid = 'AC5ca4c3a45023fa5a0976964cd381c6f2';  // Replace with your Twilio Account SID
const twilioAuthToken = 'MBJ4DQmSicZYLwR2FOXdkuBuAlBU1s9V';    // Replace with your Twilio Auth Token
const twilioClient = twilio(twilioAccountSid, twilioAuthToken);

app.use(cors());
app.use(express.json());

const openai = new OpenAI({
  apiKey: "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",  // Replace with your OpenAI API key
});

const threadByUser = {};  // Store thread IDs by user

// WhatsApp webhook route
app.post("/chat", async (req, res) => {
  const assistantIdToUse = "asst_sNgyGhewpgejveQbTsigaUGw";  // Replace with your assistant ID
  const modelToUse = "gpt-4o";  // Specify the model you want to use
  const userMessage = req.body.Body;  // WhatsApp message from the user
  const from = req.body.From;  // Sender's WhatsApp number

  

  // Generate a unique ID for the user based on their WhatsApp number
  const userId = from;

  // Create a new thread if it's the user's first message
  if (!threadByUser[userId]) {
    try {
      const myThread = await openai.beta.threads.create();
      console.log("New thread created with ID: ", myThread.id, "\n");
      threadByUser[userId] = myThread.id;  // Store the thread ID for this user
    } catch (error) {
      console.error("Error creating thread:", error);
      res.status(500).json({ error: "Internal server error" });
      return;
    }
  }

  // Add a Message to the Thread
  try {
    const myThreadMessage = await openai.beta.threads.messages.create(
      threadByUser[userId],  // Use the stored thread ID for this user
      {
        role: "user",
        content: "List issues what was discussed in 2014",
      }
    );
    console.log("This is the message object: ", myThreadMessage, "\n");

    // Run the Assistant
    const myRun = await openai.beta.threads.runs.create(
      threadByUser[userId],  // Use the stored thread ID for this user
      {
        assistant_id: assistantIdToUse,
        instructions: "You are ParlyAI. You are knowledge base focuses on the hansard documents and parliament-related documents in your memory and you will give responses based on that.",  // Your instructions here
        tools: [
          { type: "file_search" },  // Retrieval tool
        ],
      }
    );

    console.log("This is the run object: ", myRun, "\n");

    // Periodically retrieve the Run to check on its status
    const retrieveRun = async () => {
      let keepRetrievingRun;

      while (myRun.status !== "completed") {
        keepRetrievingRun = await openai.beta.threads.runs.retrieve(
          threadByUser[userId],  // Use the stored thread ID for this user
          myRun.id
        );

        console.log(`Run status: ${keepRetrievingRun.status}`);

        if (keepRetrievingRun.status === "completed") {
          console.log("\n");
          break;
        }
      }
    };
    await retrieveRun();

    // Retrieve the Messages added by the Assistant to the Thread
    const allMessages = await openai.beta.threads.messages.list(
      threadByUser[userId]  // Use the stored thread ID for this user
    );

    const assistantReply = allMessages.data[0].content[0].text.value;

    // Send the response back to WhatsApp using Twilio
    twilioClient.messages.create({
      body: assistantReply,
      from: 'whatsapp:+14155238886',  // Replace with your Twilio WhatsApp number
      to: from,
    });

    res.status(200).send('Message processed');
  } catch (error) {
    console.error("Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
