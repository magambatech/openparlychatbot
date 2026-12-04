# Parlybot Backend

WhatsApp chatbot backend for OpenParly. It receives WhatsApp webhook messages, sends user questions to the OpenAI Responses API, returns assistant replies through Whapi, and records inbound/outbound exchanges in Firebase Realtime Database.

## Message flow

1. Whapi posts message updates to `POST /chat`.
2. The backend validates and queues inbound text per user to preserve message order.
3. It reads or creates an OpenAI Conversation ID stored under `logs/{phone}/_meta/openaiConversation`.
4. It sends the question to `/responses` with instructions from `PROMPT.md` and File Search configured for the supplied vector stores.
5. It sends the assistant answer through Whapi and logs both sides under `logs/{phone}/{recordId}/inbound` and `outbound`.

## API

- `GET /health` — process health check.
- `POST /chat` — Whapi webhook; optionally protected with `x-webhook-token` when `WEBHOOK_SECRET` is configured.
- `GET /messages` — returns the `logs` tree for the NLP service; requires `Authorization: Bearer <ANALYTICS_API_TOKEN>`.
- `GET /search?phone={digits}` — returns one user's logs; same bearer authentication.

## Configuration

Set `OPENAI_MODEL` and one or more comma-separated `OPENAI_VECTOR_STORE_IDS`, along with `OPENAI_API_KEY`, `WHAPI_TOKEN`, `FIREBASE_SERVICE_ACCOUNT_JSON`, and `ANALYTICS_API_TOKEN`, in your deployment secret store. The backend reads assistant instructions from `PROMPT.md`; update that file to change the bot's behavior. Set `WEBHOOK_SECRET` to the matching Whapi webhook header when webhook verification is enabled.

Never commit real credentials. Render's production service is `parlybotbackend`.

## Local development

Requires Node.js 22. Install dependencies with `npm install`, then run `npm start`. Run the unit suite with `npm test`.

## Database layout

```text
logs/{phone}/
  _meta/openaiConversation/{conversationId,updatedAt}
  {recordId}/inbound/{text,timestamp}
  {recordId}/outbound/{text,timestamp}
```

The NLP service reads `logs` through the authenticated `/messages` endpoint. The legacy `openaiConversations` path is checked to preserve existing OpenAI conversation continuity; new state is placed under `logs`.
