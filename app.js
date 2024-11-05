const express = require("express");
const cors = require("cors");
const twilio = require("twilio");
require('dotenv').config();

const app = express();

app.use(cors());
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Twilio setup using environment variables
const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
const twilioNumber = process.env.TWILIO_WHATSAPP_NUMBER;
const client = twilio(accountSid, authToken);

// WhatsApp webhook route
app.post("/chat", async (req, res) => {
  const incomingMsg = req.body.Body;
  const from = req.body.From;

  // Log the message to the console
  console.log(`Received message: '${incomingMsg}' from ${from}`);

  try {
    // Send the same message back to the user
    await client.messages.create({
      body: incomingMsg,
      from: twilioNumber,
      to: from,
    });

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
