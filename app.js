const express = require("express");
const cors = require("cors");
const OpenAI = require("openai");
const twilio = require("twilio");

const app = express();

// Twilio setup
const twilioAccountSid = 'AC5ca4c3a45023fa5a0976964cd381c6f2';  // Replace with your Twilio Account SID
const twilioAuthToken = 'f092d1a21223aab157fd440978e85c55' //'MBJ4DQmSicZYLwR2FOXdkuBuAlBU1s9V';    // Replace with your Twilio Auth Token
const twilioWhatsAppNumber = 'whatsapp:+14155238886';
const twilioClient = twilio(twilioAccountSid, twilioAuthToken);

const openai = new OpenAI({
  apiKey: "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",  // Replace with your OpenAI API key
});


app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(express.json());

app.post("/chat", async (req, res) => {
  const userMessage = req.body?.Body; // Use optional chaining to safely access properties
  const from = req.body?.From;

  if (!userMessage || !from) {
    return res.status(400).json({ error: "Invalid request: Missing message content or sender information" });
  }

  try {
    // First message
    const message1 = await twilioClient.messages.create({
      body: userMessage,
      from: twilioWhatsAppNumber,
      to: from,
    });

    console.log("First message sent, SID:", message1.sid);

    // Second message with content SID
    const message2 = await twilioClient.messages.create({
      from: twilioWhatsAppNumber,
      contentSid: 'HXb5b62575e6e4ff6129ad7c8efe1f983e',
      to: `whatsapp:${from}`,
    });

    console.log("Second message sent, SID:", message2.sid);

    res.status(200).send('Message processed');
  } catch (error) {
    console.error("Error sending message:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});