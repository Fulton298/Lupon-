import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const MODEL = process.env.POLYMATH_MODEL || "claude-opus-5-5";
const EFFORT = process.env.POLYMATH_EFFORT || "high";

const MAX_BODY_BYTES = 200_000;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_TURNS = 40;
const RATE_LIMIT = { windowMs: 60_000, max: 10 };

const SYSTEM_PROMPT = fs.readFileSync(path.join(here, "system-prompt.md"), "utf8");
const PUBLIC_DIR = path.join(here, "public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

// Reads ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN / an `ant auth login` profile).
const client = new Anthropic();

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_LIMIT.windowMs);
  if (recent.length >= RATE_LIMIT.max) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of hits) {
    if (times.every((t) => now - t >= RATE_LIMIT.windowMs)) hits.delete(ip);
  }
}, RATE_LIMIT.windowMs).unref();

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Accepts [{role: "user"|"assistant", content: string}, ...] ending with a user turn.
function parseMessages(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const list = data?.messages;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_TURNS) return null;
  const messages = [];
  for (const m of list) {
    if (m?.role !== "user" && m?.role !== "assistant") return null;
    if (typeof m.content !== "string") return null;
    const content = m.content.trim();
    if (!content || content.length > MAX_MESSAGE_CHARS) return null;
    messages.push({ role: m.role, content });
  }
  if (messages[0].role !== "user" || messages.at(-1).role !== "user") return null;
  return messages;
}

function describeError(error) {
  if (error instanceof Anthropic.AuthenticationError) {
    return "The server's Anthropic API key is missing or invalid. Set ANTHROPIC_API_KEY and restart.";
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return "The server's API key is not allowed to use this model.";
  }
  if (error instanceof Anthropic.RateLimitError) {
    return "The Polymath is busy right now. Please try again in a minute.";
  }
  if (error instanceof Anthropic.BadRequestError) {
    return "The request was rejected by the model API. Try shortening your message or starting a new matter.";
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return "Could not reach the model API. Check the server's internet connection.";
  }
  if (error instanceof Anthropic.APIError) {
    return "The model API had a problem. Please try again.";
  }
  if (/api[_ ]?key|auth/i.test(error?.message || "") && !process.env.ANTHROPIC_API_KEY) {
    return "The server has no Anthropic API key. Set ANTHROPIC_API_KEY and restart.";
  }
  return "Something went wrong on the server. Please try again.";
}

async function handleAsk(req, res) {
  const ip = req.socket.remoteAddress || "unknown";
  if (rateLimited(ip)) {
    return sendJson(res, 429, { error: "Too many requests. Please wait a minute and try again." });
  }

  let messages;
  try {
    messages = parseMessages(await readBody(req));
  } catch (error) {
    return sendJson(res, error.status || 400, { error: error.message });
  }
  if (!messages) {
    return sendJson(res, 400, { error: "Invalid request. Send your matter as text (max 20,000 characters)." });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  let stream;
  res.on("close", () => {
    if (!res.writableEnded) stream?.abort();
  });

  try {
    stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 32000,
      output_config: { effort: EFFORT },
      // If the model declines on a safety-classifier false positive, the API
      // re-runs the request on a fallback model within the same call.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      messages,
    });

    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        send("delta", { text: event.delta.text });
      }
    }

    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") {
      send("error", { error: "The Polymath can't help with this request. Try rephrasing your matter." });
    } else {
      send("done", { truncated: final.stop_reason === "max_tokens" });
    }
  } catch (error) {
    if (res.destroyed) return;
    if (!(error instanceof Anthropic.APIUserAbortError)) {
      console.error("ask failed:", error?.status ?? "", error?.message ?? error);
      send("error", { error: describeError(error) });
    }
  } finally {
    res.end();
  }
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const file = path.resolve(PUBLIC_DIR, rel);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/api/ask") {
    handleAsk(req, res).catch((error) => {
      console.error(error);
      if (!res.headersSent) sendJson(res, 500, { error: "Server error." });
      else res.end();
    });
  } else if (req.method === "GET" || req.method === "HEAD") {
    try {
      serveStatic(req, res);
    } catch {
      res.writeHead(400).end("Bad request");
    }
  } else {
    res.writeHead(405).end("Method not allowed");
  }
});

server.listen(PORT, () => {
  console.log(`The Polymath is listening on http://localhost:${PORT} (model: ${MODEL}, effort: ${EFFORT})`);
});
