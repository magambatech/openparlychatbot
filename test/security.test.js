const test = require("node:test");
const assert = require("node:assert/strict");
const { safeEqual } = require("../lib/security");
const { isValidPhone, normalizeIncomingMessage } = require("../lib/validation");

test("safeEqual compares secrets without accepting missing or partial values", () => {
  assert.equal(safeEqual("secret", "secret"), true);
  assert.equal(safeEqual("secret", "other"), false);
  assert.equal(safeEqual("secret", "sec"), false);
  assert.equal(safeEqual(undefined, "secret"), false);
});

test("phone validation only accepts 6 to 20 digits", () => {
  assert.equal(isValidPhone("263771234567"), true);
  assert.equal(isValidPhone("12345"), false);
  assert.equal(isValidPhone("26377/../admin"), false);
});

test("incoming WhatsApp messages are normalized", () => {
  assert.deepEqual(normalizeIncomingMessage({
    from_me: false,
    chat_id: "263771234567@s.whatsapp.net",
    text: { body: "  Hello  " },
  }), { userId: "263771234567", userMessage: "Hello" });
  assert.equal(normalizeIncomingMessage({ from_me: true }), null);
  assert.equal(normalizeIncomingMessage({ chat_id: "bad", text: { body: "Hello" } }), null);
});
