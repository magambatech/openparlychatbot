const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");

const app = express();


app.use(cors());
app.use(express.json());

const openai = new OpenAI({
    apiKey: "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",  // Replace with your OpenAI API key
  });
  
const threadByUser = {}; // Store thread IDs by user

app.post("/chat", async (req, res) => {
  const assistantIdToUse = "asst_sNgyGhewpgejveQbTsigaUGw"; // Replace with your assistant ID
  const modelToUse = "gpt-4o"; // Specify the model you want to use
  const userId = req.body.userId; // You should include the user ID in the request

  // Create a new thread if it's the user's first message
  if (!threadByUser[userId]) {
    try {
      const myThread = await openai.beta.threads.create();
      console.log("New thread created with ID: ", myThread.id, "\n");
      threadByUser[userId] = myThread.id; // Store the thread ID for this user
    } catch (error) {
      console.error("Error creating thread:", error);
      res.status(500).json({ error: "Internal server error" });
      return;
    }
  }

  const userMessage = req.body.message;

  // Add a Message to the Thread
  try {
    const myThreadMessage = await openai.beta.threads.messages.create(
      threadByUser[userId], // Use the stored thread ID for this user
      {
        role: "user",
        content: userMessage,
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
          threadByUser[userId], // Use the stored thread ID for this user
          myRun.id
        );

        console.log(`Run status: ${keepRetrievingRun.status}`);

        if (keepRetrievingRun.status === "completed") {
          console.log("\n");
          break;
        }
      }
    };
    retrieveRun();

    // Retrieve the Messages added by the Assistant to the Thread
    const waitForAssistantMessage = async () => {
      await retrieveRun();

      const allMessages = await openai.beta.threads.messages.list(
        threadByUser[userId] // Use the stored thread ID for this user
      );

      // Send the response back to the front end
      res.status(200).json({
        response: allMessages.data[0].content[0].text.value,
      });
      console.log(
        "------------------------------------------------------------ \n"
      );

      console.log("User: ", myThreadMessage.content[0].text.value);
      console.log("Assistant: ", allMessages.data[0].content[0].text.value);
    };
    waitForAssistantMessage();
  } catch (error) {
    console.error("Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});