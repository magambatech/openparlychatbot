const PHONE_PATTERN = /^\d{6,20}$/;

function normalizeIncomingMessage(message) {
  if (!message || typeof message !== "object" || message.from_me) return null;
  const text = message.text?.body;
  const chatId = message.chat_id;
  if (typeof text !== "string" || !text.trim() || text.length > 4000) return null;
  if (typeof chatId !== "string") return null;
  const phone = chatId.split("@")[0];
  if (!PHONE_PATTERN.test(phone)) return null;
  return { userId: phone, userMessage: text.trim() };
}

function isValidPhone(phone) {
  return typeof phone === "string" && PHONE_PATTERN.test(phone);
}

module.exports = { isValidPhone, normalizeIncomingMessage, PHONE_PATTERN };
