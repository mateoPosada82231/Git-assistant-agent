import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

// End-to-end checks of the proxy against a local mock, so they run without Databricks.

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "..", "server.js");

const answerWith = (text, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      output: [{ type: "message", content: [{ type: "output_text", text }] }],
    }),
  );
};

let upstream;
let proxy;
let baseUrl;
const upstreamCalls = [];

before(async () => {
  upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (req.url !== "/serving-endpoints/git_agent_endpoint/invocations") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }

      const body = JSON.parse(raw);
      const text = (body.input ?? []).map((message) => message.content).join(" ");

      upstreamCalls.push({ authorization: req.headers.authorization, body });

      if (text.includes("UNAUTHORIZED")) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (text.includes("RATE")) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (text.includes("SLOW")) {
        setTimeout(() => answerWith("late", res), 4000).unref();
        return;
      }

      answerWith(`echo:${text}`, res);
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  proxy = spawn(process.execPath, [serverPath], {
    cwd: path.join(here, ".."),
    env: {
      ...process.env,
      DATABRICKS_HOST: `http://127.0.0.1:${upstream.address().port}`,
      DATABRICKS_TOKEN: "dapi-fake-for-tests",
      SERVING_ENDPOINT: "git_agent_endpoint",
      PORT: "0",
      REQUEST_TIMEOUT_MS: "800",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  baseUrl = await new Promise((resolve, reject) => {
    let output = "";
    proxy.stdout.on("data", (chunk) => {
      output += chunk;
      const match = /http:\/\/localhost:(\d+)/.exec(output);
      if (match) resolve(`http://127.0.0.1:${match[1]}`);
    });
    proxy.on("exit", (code) => reject(new Error(`proxy exited with ${code}`)));
  });
});

after(() => {
  proxy?.kill();
  upstream?.close();
});

const post = (body) =>
  fetch(`${baseUrl}/api/ask`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const ask = (question) => post({ question });

test("health never exposes the token", async () => {
  const body = await (await fetch(`${baseUrl}/api/health`)).text();

  assert.equal(body.includes("dapi-fake"), false);
  assert.equal(JSON.parse(body).endpoint, "git_agent_endpoint");
});

test("sends a single stateless turn with a bearer token", async () => {
  const response = await ask("hola");

  assert.equal(response.status, 200);
  assert.equal((await response.json()).answer, "echo:hola");

  const { authorization, body } = upstreamCalls.at(-1);
  assert.equal(authorization, "Bearer dapi-fake-for-tests");
  assert.deepEqual(body, { input: [{ role: "user", content: "hola" }] });
});

test("rejects bad questions with 400", async () => {
  for (const body of [{}, { question: "   " }, { question: 42 }, { question: "x".repeat(6001) }]) {
    assert.equal((await post(body)).status, 400);
  }
});

test("rejects a malformed JSON body as JSON, not an HTML stack trace", async () => {
  const response = await post("{not json");

  assert.equal(response.status, 400);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  assert.equal((await response.json()).error, "El body no es un JSON valido.");
});

test("maps a 401 to an actionable token message", async () => {
  const response = await ask("UNAUTHORIZED");

  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /DATABRICKS_TOKEN/);
});

test("maps a 429 to a retry hint", async () => {
  const response = await ask("RATE");

  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /reintenta/);
});

test("maps a slow upstream to 504", async () => {
  assert.equal((await ask("SLOW")).status, 504);
});

test("unknown paths are 404 and the served front has no credentials", async () => {
  assert.equal((await fetch(`${baseUrl}/api/nope`)).status, 404);

  const appScript = await (await fetch(`${baseUrl}/app.js`)).text();
  assert.equal(appScript.includes("dapi-fake"), false);
});
