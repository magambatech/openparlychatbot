const crypto = require("crypto");

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function bearerToken(req) {
  const authorization = req.get("authorization") || "";
  return authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
}

function requireBearerToken(expectedToken) {
  return (req, res, next) => {
    if (!expectedToken || !safeEqual(bearerToken(req), expectedToken)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    return next();
  };
}

function verifyWebhook(expectedToken) {
  return (req, res, next) => {
    if (!expectedToken) return next();
    const suppliedToken = req.get("x-webhook-token") || req.query.token || "";
    if (!safeEqual(suppliedToken, expectedToken)) {
      return res.status(401).json({ error: "Invalid webhook token" });
    }
    return next();
  };
}

module.exports = { bearerToken, requireBearerToken, safeEqual, verifyWebhook };
