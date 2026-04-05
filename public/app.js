const STORAGE_KEY = "cf-ai-memory-coach-session";

const state = {
  sessionId: localStorage.getItem(STORAGE_KEY) || crypto.randomUUID(),
  busy: false,
  pollingHandle: null
};

localStorage.setItem(STORAGE_KEY, state.sessionId);

const chatLog = document.querySelector("#chat-log");
const chatForm = document.querySelector("#chat-form");
const messageInput = document.querySelector("#message");
const sendButton = document.querySelector("#send-button");
const voiceButton = document.querySelector("#voice-button");
const refreshMemoryButton = document.querySelector("#refresh-memory");
const sessionPill = document.querySelector("#session-pill");
const memoryCard = document.querySelector("#memory-card");
const workflowCard = document.querySelector("#workflow-card");

function renderMessage(role, content) {
  const item = document.createElement("div");
  item.className = `message ${role}`;
  item.textContent = content;
  chatLog.appendChild(item);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderList(title, items) {
  if (!items?.length) {
    return `
      <div class="memory-block">
        <h3>${title}</h3>
        <p>None recorded yet.</p>
      </div>
    `;
  }

  const list = items.map((item) => `<li>${escapeHtml(item)}</li>`).join("");
  return `
    <div class="memory-block">
      <h3>${title}</h3>
      <ul>${list}</ul>
    </div>
  `;
}

function renderMemory(memory) {
  if (!memory) {
    memoryCard.innerHTML = `<p class="muted">No summary has been generated yet.</p>`;
    return;
  }

  memoryCard.innerHTML = `
    <div class="memory-block">
      <h3>Summary</h3>
      <p>${escapeHtml(memory.summary)}</p>
    </div>
    ${renderList("Goals", memory.goals)}
    ${renderList("Preferences", memory.preferences)}
    ${renderList("Constraints", memory.constraints)}
    ${renderList("Action items", memory.actionItems)}
  `;
}

function renderWorkflow(workflow) {
  if (!workflow) {
    workflowCard.innerHTML = `<p class="muted">No workflow activity yet.</p>`;
    return;
  }

  workflowCard.innerHTML = `
    <div class="memory-block">
      <h3>${escapeHtml(workflow.status.toUpperCase())}</h3>
      <p>${escapeHtml(workflow.detail)}</p>
    </div>
    <div class="memory-block">
      <h3>Instance</h3>
      <p>${escapeHtml(workflow.instanceId || "Not created")}</p>
    </div>
    <div class="memory-block">
      <h3>Updated</h3>
      <p>${escapeHtml(new Date(workflow.updatedAt).toLocaleString())}</p>
    </div>
  `;
}

function hydrateChat(messages) {
  chatLog.innerHTML = "";
  if (!messages.length) {
    renderMessage(
      "system",
      "Start with a concrete goal, preference, or constraint. After enough context is collected, the workflow will extract durable memory into the sidebar."
    );
    return;
  }

  messages.forEach((message) => renderMessage(message.role, message.content));
}

async function fetchSession() {
  const response = await fetch(`/api/session?sessionId=${encodeURIComponent(state.sessionId)}`);
  if (!response.ok) {
    throw new Error("Failed to load session");
  }

  const session = await response.json();
  sessionPill.textContent = `Session ${session.sessionId.slice(0, 12)}`;
  hydrateChat(session.messages);
  renderMemory(session.memory);
  renderWorkflow(session.workflow);
}

function setBusy(value) {
  state.busy = value;
  sendButton.disabled = value;
  refreshMemoryButton.disabled = value;
  messageInput.disabled = value;
}

function snapshotMessagesFromDom() {
  return Array.from(chatLog.querySelectorAll(".message")).map((node) => ({
    role: node.classList.contains("user")
      ? "user"
      : node.classList.contains("assistant")
        ? "assistant"
        : "system",
    content: node.textContent || ""
  }));
}

async function sendMessage(message) {
  setBusy(true);
  renderMessage("user", message);
  renderMessage("assistant", "Thinking...");

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: state.sessionId,
        message
      })
    });

    const payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.error || "Chat request failed.");
    }

    hydrateChat(payload.session.messages);
    renderMemory(payload.session.memory);
    renderWorkflow(payload.session.workflow);
  } catch (error) {
    hydrateChat([
      ...snapshotMessagesFromDom(),
      {
        role: "system",
        content: error instanceof Error ? error.message : "Unexpected error."
      }
    ]);
  } finally {
    setBusy(false);
  }
}

async function refreshMemory() {
  setBusy(true);
  try {
    const response = await fetch("/api/memory/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: state.sessionId })
    });

    const payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.error || "Failed to queue workflow.");
    }

    await fetchSession();
  } catch (error) {
    renderMessage("system", error instanceof Error ? error.message : "Unexpected error.");
  } finally {
    setBusy(false);
  }
}

function setupVoiceInput() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    voiceButton.disabled = true;
    voiceButton.textContent = "Voice unavailable";
    return;
  }

  const recognition = new SpeechRecognition();
  recognition.lang = "en-US";
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;

  voiceButton.addEventListener("click", () => {
    recognition.start();
    voiceButton.textContent = "Listening...";
  });

  recognition.addEventListener("result", (event) => {
    const transcript = event.results[0][0].transcript;
    messageInput.value = transcript;
    voiceButton.textContent = "Voice input";
  });

  recognition.addEventListener("end", () => {
    voiceButton.textContent = "Voice input";
  });
}

chatForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = messageInput.value.trim();
  if (!message || state.busy) {
    return;
  }

  messageInput.value = "";
  await sendMessage(message);
});

refreshMemoryButton.addEventListener("click", refreshMemory);

setupVoiceInput();
await fetchSession();
state.pollingHandle = window.setInterval(() => {
  fetchSession().catch((error) => {
    console.error("Session poll failed", error);
  });
}, 10000);
