import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");

// --- Configuration ---------------------------------------------------------

function readHost(rawValue) {
  const value = (rawValue ?? "").trim().replace(/\/+$/, "");
  if (!value) return "";
  return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

function readPositiveNumber(rawValue, fallback) {
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// `PORT=0` is a valid request for an ephemeral port, so it must not fall back to 3000.
function readPort(rawValue, fallback) {
  if (rawValue === undefined || rawValue === "") return fallback;
  const parsed = Number(rawValue);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535 ? parsed : fallback;
}

const DATABRICKS_HOST = readHost(process.env.DATABRICKS_HOST);
const DATABRICKS_TOKEN = (process.env.DATABRICKS_TOKEN ?? "").trim();
const DATABRICKS_CLIENT_ID = (process.env.DATABRICKS_CLIENT_ID ?? "").trim();
const DATABRICKS_CLIENT_SECRET = (process.env.DATABRICKS_CLIENT_SECRET ?? "").trim();
const SERVING_ENDPOINT = (process.env.SERVING_ENDPOINT ?? "git_agent_endpoint").trim();
const PORT = readPort(process.env.PORT, 3000);
const REQUEST_TIMEOUT_MS = readPositiveNumber(process.env.REQUEST_TIMEOUT_MS, 180_000);

const MAX_QUESTION_CHARS = 6_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_REQUESTS = 12;

// Inside a Databricks App the platform injects the app service principal credentials, so
// no secret is stored in the repo. A local run uses a personal access token instead.
const hasServicePrincipal = Boolean(DATABRICKS_CLIENT_ID && DATABRICKS_CLIENT_SECRET);
const AUTH_MODE = DATABRICKS_TOKEN ? "pat" : hasServicePrincipal ? "service-principal" : "none";
// `all-apis` is the scope Databricks documents for workspace-level M2M tokens, and it is
// what the app service principal secret is issued with. Requesting a narrower scope the
// secret was not issued for fails with `invalid_scope`. The real boundary is the service
// principal's ACLs (CAN QUERY on the endpoint), not the token scope.
const OAUTH_SCOPE = "all-apis";
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

const missing = [];
if (!DATABRICKS_HOST) missing.push("DATABRICKS_HOST");
if (AUTH_MODE === "none") {
  missing.push("DATABRICKS_TOKEN, or the app's DATABRICKS_CLIENT_ID + DATABRICKS_CLIENT_SECRET");
}
if (missing.length > 0) {
  console.error(
    `Missing ${missing.join(" and ")}. Copy env.example to .env, fill the values and start again.`,
  );
  // Never print the token, not even masked: the whole point is that it does not leak.
  process.exit(1);
}

let workspaceUrl;
try {
  workspaceUrl = new URL(DATABRICKS_HOST);
} catch {
  console.error("DATABRICKS_HOST is not a valid URL. Example: https://dbc-xxxx.cloud.databricks.com");
  process.exit(1);
}

// --- Credentials -----------------------------------------------------------

let cachedToken = { value: "", expiresAt: 0 };

/**
 * Exchanges the app service principal credentials for an OAuth token. Only used when the
 * app runs inside Databricks; a local run authenticates with `DATABRICKS_TOKEN` and never
 * reaches this function. The token is cached until shortly before it expires.
 */
async function servicePrincipalToken() {
  if (cachedToken.value && cachedToken.expiresAt > Date.now()) return cachedToken.value;

  const basic = Buffer.from(`${DATABRICKS_CLIENT_ID}:${DATABRICKS_CLIENT_SECRET}`).toString("base64");

  let response;
  try {
    response = await fetch(`${DATABRICKS_HOST}/oidc/v1/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: OAUTH_SCOPE }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    // A timeout or a network failure here is an authentication problem, not a slow agent.
    // Log the error class only: the request carries the client secret.
    console.error(`[auth] oauth token request failed: ${error?.name ?? "network error"}`);
    const authError = new Error(`token endpoint unreachable: ${error?.name ?? "network error"}`);
    authError.name = "AuthError";
    throw authError;
  }

  if (!response.ok) {
    // Log the status only: the response body describes the credential.
    console.error(`[auth] oauth token request failed: ${response.status}`);
    const error = new Error(`token endpoint responded ${response.status}`);
    error.name = "AuthError";
    throw error;
  }

  const payload = await response.json();
  const lifetimeMs = Number(payload.expires_in ?? 3600) * 1000;
  cachedToken = {
    value: payload.access_token,
    expiresAt: Date.now() + lifetimeMs - TOKEN_EXPIRY_MARGIN_MS,
  };

  return cachedToken.value;
}

async function authorizationHeader() {
  if (AUTH_MODE === "pat") return `Bearer ${DATABRICKS_TOKEN}`;
  return `Bearer ${await servicePrincipalToken()}`;
}

// --- Request helpers -------------------------------------------------------

function normalizeQuestion(value) {
  if (typeof value !== "string") return null;

  const question = value.trim();
  if (!question || question.length > MAX_QUESTION_CHARS) return null;

  return question;
}

// The agent answers with the OpenAI Responses shape, so the text lives inside the
// content parts of the message items. Chat-completions shapes are accepted as a
// fallback in case the endpoint is later replaced by a plain LLM.
function extractAnswer(payload) {
  if (typeof payload === "string") return payload.trim();
  if (!payload || typeof payload !== "object") return "";

  if (typeof payload.output_text === "string" && payload.output_text.trim()) {
    return payload.output_text.trim();
  }

  const parts = [];
  for (const item of Array.isArray(payload.output) ? payload.output : []) {
    if (!item || typeof item !== "object") continue;
    if (item.type !== undefined && item.type !== "message") continue;
    for (const part of Array.isArray(item.content) ? item.content : []) {
      if (part && typeof part.text === "string") parts.push(part.text);
    }
  }
  if (parts.length > 0) return parts.join("\n").trim();

  const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
  const choiceText = choice?.message?.content;
  return typeof choiceText === "string" ? choiceText.trim() : "";
}

function describeUpstreamError(status, body) {
  const detail = typeof body === "string" ? body.slice(0, 500) : JSON.stringify(body ?? {}).slice(0, 500);

  if (status === 401 || status === 403) {
    return {
      status: 502,
      message:
        "Databricks rechazo el token. Revisa DATABRICKS_TOKEN en el .env y que el usuario " +
        "tenga CAN QUERY sobre el endpoint.",
      detail,
    };
  }
  if (status === 404) {
    return {
      status: 502,
      message: `No existe el endpoint '${SERVING_ENDPOINT}'. Revisa SERVING_ENDPOINT en el .env.`,
      detail,
    };
  }
  if (status === 429 || status === 503) {
    return {
      status: 503,
      message: "El endpoint esta arrancando o saturado. Espera unos segundos y reintenta.",
      detail,
    };
  }
  return { status: 502, message: `El endpoint respondio ${status}.`, detail };
}

const rateBuckets = new Map();

function isRateLimited(address) {
  const now = Date.now();
  const hits = (rateBuckets.get(address) ?? []).filter((time) => now - time < RATE_LIMIT_WINDOW_MS);

  if (hits.length >= RATE_LIMIT_REQUESTS) {
    rateBuckets.set(address, hits);
    return true;
  }

  hits.push(now);
  rateBuckets.set(address, hits);
  return false;
}

// --- App -------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");
// Behind the Databricks app proxy every request arrives from the same socket address, so
// the rate limit has to read the forwarded client address instead of the socket one.
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.use(express.static(publicDir));

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    endpoint: SERVING_ENDPOINT,
    workspace: workspaceUrl.host,
  });
});

app.post("/api/ask", async (req, res) => {
  if (isRateLimited(req.ip ?? "unknown")) {
    res.status(429).json({ error: "Demasiadas preguntas seguidas. Espera un minuto." });
    return;
  }

  const question = normalizeQuestion(req.body?.question);
  if (!question) {
    res.status(400).json({
      error: `Envia 'question' como texto de 1 a ${MAX_QUESTION_CHARS} caracteres.`,
    });
    return;
  }

  // The agent is stateless: `input` carries the question and nothing else. Sending a
  // history would change nothing, since the endpoint keeps no conversation state.
  const body = { input: [{ role: "user", content: question }] };

  try {
    const response = await fetch(
      `${DATABRICKS_HOST}/serving-endpoints/${encodeURIComponent(SERVING_ENDPOINT)}/invocations`,
      {
        method: "POST",
        headers: {
          Authorization: await authorizationHeader(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );

    const raw = await response.text();

    if (!response.ok) {
      // Log the status only. The response body may contain internal identifiers.
      console.error(`[ask] endpoint responded ${response.status}`);
      const upstream = describeUpstreamError(response.status, raw);
      res.status(upstream.status).json({ error: upstream.message, detail: upstream.detail });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      res.status(502).json({ error: "El endpoint devolvio una respuesta que no es JSON." });
      return;
    }

    const answer = extractAnswer(payload);
    if (!answer) {
      res.status(502).json({ error: "El endpoint no devolvio texto en la respuesta." });
      return;
    }

    res.json({ answer });
  } catch (error) {
    if (error?.name === "AuthError") {
      res.status(502).json({
        error:
          "No se pudo autenticar contra Databricks. Revisa DATABRICKS_TOKEN en el .env (local) " +
          "o que el service principal de la app tenga CAN QUERY sobre el endpoint.",
      });
      return;
    }

    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      res.status(504).json({
        error:
          "El agente tardo demasiado. La primera pregunta despues de un rato tarda mas " +
          "porque el endpoint escala desde cero; reintenta.",
      });
      return;
    }

    console.error(`[ask] request failed: ${error?.name ?? "unknown error"}`);
    res.status(502).json({ error: "No se pudo contactar el workspace de Databricks." });
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: "Not found" });
});

// `express.json` rejects a malformed body before the routes run. Without this handler,
// Express answers with its default HTML page, which leaks a stack trace and absolute paths.
app.use((error, _req, res, _next) => {
  if (error?.type === "entity.parse.failed") {
    res.status(400).json({ error: "El body no es un JSON valido." });
    return;
  }

  if (error?.type === "entity.too.large") {
    res.status(413).json({ error: "El body supera el limite de 1 MB." });
    return;
  }

  console.error(`[proxy] unexpected error: ${error?.name ?? "unknown"}`);
  res.status(500).json({ error: "Error interno del proxy." });
});

const server = app.listen(PORT, () => {
  const { port } = server.address();
  console.log(`Front:      http://localhost:${port}`);
  console.log(`Endpoint:   ${SERVING_ENDPOINT}`);
  console.log(`Workspace:  ${workspaceUrl.host}`);
  console.log(`Auth:       ${AUTH_MODE}`);
});
