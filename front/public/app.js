const form = document.getElementById("ask");
const input = document.getElementById("question");
const submit = document.getElementById("submit");
const counter = document.getElementById("counter");
const answerCard = document.getElementById("answer");
const answerBody = document.getElementById("answer-body");
const answerMeta = document.getElementById("answer-meta");
const endpointPill = document.getElementById("endpoint-pill");

const MAX_QUESTION_CHARS = 6000;
const SLOW_HINT_MS = 7000;

let busy = false;

// --- Rendering -------------------------------------------------------------

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function renderInline(rawText) {
  return escapeHtml(rawText)
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
}

/** Lines starting with `>` become a styled note instead of a literal angle bracket. */
function renderText(chunk) {
  const lines = chunk.split("\n");
  const out = [];
  let quote = [];

  const flushQuote = () => {
    if (quote.length === 0) return;
    out.push(`<blockquote>${renderInline(quote.join("\n"))}</blockquote>`);
    quote = [];
  };

  for (const line of lines) {
    if (line.startsWith("> ")) {
      quote.push(line.slice(2));
      continue;
    }
    if (line === ">") {
      quote.push("");
      continue;
    }

    flushQuote();
    out.push(renderInline(line));
  }

  flushQuote();
  return out.join("\n");
}

/**
 * Minimal renderer: fenced code blocks, blockquotes, inline code and bold. Everything else
 * keeps the original line breaks (the container uses `white-space: pre-wrap`), so numbered
 * lists from the agent stay readable without a full markdown dependency.
 */
function renderMarkdown(source) {
  const chunks = source.split(/```/);

  return chunks
    .map((chunk, index) => {
      if (index % 2 === 1) {
        const newline = chunk.indexOf("\n");
        const body = newline === -1 ? chunk : chunk.slice(newline + 1);
        return `<pre><code>${escapeHtml(body.replace(/\n$/, ""))}</code></pre>`;
      }

      // Blank lines right next to a fence would double the spacing given by the <pre> margin.
      let text = chunk;
      if (index > 0) text = text.replace(/^\n+/, "");
      if (index < chunks.length - 1) text = text.replace(/\n+$/, "");

      return renderText(text);
    })
    .join("");
}

// --- Answer panel ----------------------------------------------------------

function showLoading() {
  answerCard.hidden = false;
  answerCard.classList.remove("is-error");
  answerMeta.textContent = "";
  answerBody.innerHTML = `
    <span class="typing" role="status">
      <span></span><span></span><span></span>
    </span>
  `;
}

function showSlowHint() {
  if (answerBody.querySelector(".slow-hint")) return;

  const hint = document.createElement("p");
  hint.className = "slow-hint";
  hint.textContent =
    "El endpoint escala desde cero, así que la primera pregunta puede tardar un minuto.";
  answerBody.append(hint);
}

function showError(message) {
  answerCard.hidden = false;
  answerCard.classList.add("is-error");
  answerMeta.textContent = "";
  answerBody.innerHTML = `<p class="text">${renderInline(message)}</p>`;
}

function showAnswer(text, seconds) {
  answerCard.hidden = false;
  answerCard.classList.remove("is-error");
  answerMeta.textContent = `${seconds}s`;
  answerBody.innerHTML = `<div class="text">${renderMarkdown(text)}</div>`;
}

// --- Composer --------------------------------------------------------------

function updateCounter() {
  const length = (input.value ?? "").length;
  counter.textContent = `${length} / ${MAX_QUESTION_CHARS}`;
}

function autosize() {
  input.style.height = "auto";
  input.style.height = `${Math.min(Math.max(input.scrollHeight, 84), 220)}px`;
}

function setBusy(value) {
  busy = value;
  submit.disabled = value;
  input.disabled = value;
  submit.textContent = value ? "Consultando…" : "Preguntar";

  if (!value) {
    input.focus();
    autosize();
  }
}

async function ask(question) {
  if (busy) return;

  const value = question.trim();
  if (!value) return;

  setBusy(true);
  showLoading();
  answerCard.scrollIntoView({ behavior: "smooth", block: "nearest" });

  const startedAt = Date.now();
  const slowTimer = setTimeout(showSlowHint, SLOW_HINT_MS);

  try {
    const response = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: value }),
    });

    const payload = await response.json().catch(() => ({}));
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);

    if (!response.ok) {
      const detail = payload.detail ? `\n\n${payload.detail}` : "";
      showError(`${payload.error ?? "Error inesperado."}${detail}`);
      return;
    }

    showAnswer(payload.answer, seconds);
  } catch {
    showError("No se pudo llegar al proxy local. Revisá que `npm start` siga corriendo.");
  } finally {
    clearTimeout(slowTimer);
    setBusy(false);
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void ask(input.value);
});

input.addEventListener("input", () => {
  updateCounter();
  autosize();
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void ask(input.value);
  }
});

document.querySelectorAll(".example").forEach((button) => {
  button.addEventListener("click", () => {
    input.value = button.textContent ?? "";
    updateCounter();
    autosize();
    void ask(input.value);
  });
});

// --- Boot ------------------------------------------------------------------

updateCounter();
autosize();

fetch("/api/health")
  .then((response) => (response.ok ? response.json() : Promise.reject(new Error("health"))))
  .then((info) => {
    endpointPill.textContent = `endpoint: ${info.endpoint}`;
    endpointPill.title = `Workspace: ${info.workspace}`;
  })
  .catch(() => {
    endpointPill.textContent = "endpoint: error";
  });

input.focus();
