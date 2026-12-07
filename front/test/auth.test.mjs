import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

// Inside a Databricks App the proxy gets no token: the runtime injects the app service
// principal credentials and `server.js` trades them for an OAuth token. This file checks
// that exchange against a local mock, so it runs without a workspace.

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "..", "server.js");

const CLIENT_ID = "client-id-from-the-runtime";
const CLIENT_SECRET = "client-secret-from-the-runtime";

let upstream;
let proxy;
let baseUrl;
let issuedTokens = 0;

const tokenRequests = [];
const invocationAuth = [];
const logs = [];

before(async () => {
  upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (req.url === "/oidc/v1/token") {
        tokenRequests.push({
          authorization: req.headers.authorization,
          contentType: req.headers["content-type"],
          body: Object.fromEntries(new URLSearchParams(raw)),
        });

        issuedTokens += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: `oauth-token-${issuedTokens}`, expires_in: 120 }));
        return;
      }

      if (req.url === "/serving-endpoints/git_agent_endpoint/invocations") {
        invocationAuth.push(req.headers.authorization);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          }),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  proxy = spawn(process.execPath, [serverPath], {
    cwd: path.join(here, ".."),
    env: {
      ...process.env,
      DATABRICKS_HOST: `http://127.0.0.1:${upstream.address().port}`,
      // Empty on purpose: this run must take the service principal path, not the PAT one.
      DATABRICKS_TOKEN: "",
      DATABRICKS_CLIENT_ID: CLIENT_ID,
      DATABRICKS_CLIENT_SECRET: CLIENT_SECRET,
      SERVING_ENDPOINT: "git_agent_endpoint",
      PORT: "0",
      REQUEST_TIMEOUT_MS: "5000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  proxy.stderr.on("data", (chunk) => logs.push(chunk.toString()));

  baseUrl = await new Promise((resolve, reject) => {
    let output = "";
    proxy.stdout.on("data", (chunk) => {
      output += chunk;
      logs.push(chunk.toString());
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

const ask = () =>
  fetch(`${baseUrl}/api/ask`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question: "hola" }),
  });

test("trades the service principal credentials for an OAuth token", async () => {
  const response = await ask();

  assert.equal(response.status, 200);
  assert.equal((await response.json()).answer, "ok");

  const tokenRequest = tokenRequests[0];
  assert.equal(
    tokenRequest.authorization,
    `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`,
  );
  assert.match(tokenRequest.contentType ?? "", /application\/x-www-form-urlencoded/);
  assert.equal(tokenRequest.body.grant_type, "client_credentials");
  assert.equal(tokenRequest.body.scope, "all-apis");
});

test("sends the issued token to the serving endpoint", () => {
  assert.equal(invocationAuth.at(-1), "Bearer oauth-token-1");
});

test("reuses the cached token instead of asking for a new one", async () => {
  assert.equal((await ask()).status, 200);

  assert.equal(issuedTokens, 1);
  assert.equal(invocationAuth.at(-1), "Bearer oauth-token-1");
});

test("never writes the client secret or the token to the logs", () => {
  const output = logs.join("");

  assert.equal(output.includes(CLIENT_SECRET), false);
  assert.equal(output.includes("oauth-token-1"), false);
  assert.match(output, /Auth:\s+service-principal/);
});

test("maps an unreachable token endpoint to an auth error, not a timeout", async () => {
  // Port 1 refuses connections, so the OAuth request fails before the agent is called.
  const broken = spawn(process.execPath, [serverPath], {
    cwd: path.join(here, ".."),
    env: {
      ...process.env,
      DATABRICKS_HOST: "http://127.0.0.1:1",
      DATABRICKS_TOKEN: "",
      DATABRICKS_CLIENT_ID: CLIENT_ID,
      DATABRICKS_CLIENT_SECRET: CLIENT_SECRET,
      PORT: "0",
      REQUEST_TIMEOUT_MS: "30000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const url = await new Promise((resolve, reject) => {
      let output = "";
      broken.stdout.on("data", (chunk) => {
        output += chunk;
        const match = /http:\/\/localhost:(\d+)/.exec(output);
        if (match) resolve(`http://127.0.0.1:${match[1]}`);
      });
      broken.on("exit", (code) => reject(new Error(`proxy exited with ${code}`)));
    });

    const response = await fetch(`${url}/api/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "hola" }),
    });

    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /No se pudo autenticar/);
  } finally {
    broken.kill();
  }
});
