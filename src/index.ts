import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

type ChatRole = "system" | "user" | "assistant";

type ChatMessage = {
  role: ChatRole;
  content: string;
  timestamp: string;
};

type MemorySummary = {
  summary: string;
  preferences: string[];
  goals: string[];
  constraints: string[];
  actionItems: string[];
  updatedAt: string;
};

type WorkflowSnapshot = {
  instanceId: string;
  status: "idle" | "queued" | "running" | "complete" | "error";
  detail: string;
  updatedAt: string;
};

type SessionData = {
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
  memory: MemorySummary | null;
  workflow: WorkflowSnapshot | null;
};

type MemoryRefreshParams = {
  sessionId: string;
  trigger: "auto" | "manual";
  requestedAt: string;
};

interface Env {
  AI: Ai;
  ASSETS: Fetcher;
  CHAT_SESSIONS: DurableObjectNamespace;
  MEMORY_WORKFLOW: Workflow;
}

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const MAX_CONTEXT_MESSAGES = 12;

const CHAT_SYSTEM_PROMPT = [
  "You are Memory Coach, an AI assistant running on Cloudflare.",
  "Be concise, useful, and practical.",
  "Use the conversation memory when relevant, but do not invent facts.",
  "If the user's goal or preference is unclear, ask one direct follow-up question instead of making assumptions."
].join(" ");

const MEMORY_SYSTEM_PROMPT = [
  "You extract durable memory from a conversation.",
  "Return JSON only.",
  "Use this schema:",
  "{",
  '"summary": string,',
  '"preferences": string[],',
  '"goals": string[],',
  '"constraints": string[],',
  '"actionItems": string[]',
  "}",
  "Keep arrays short and specific.",
  "If a field has no strong evidence, return an empty array."
].join(" ");

function nowIso(): string {
  return new Date().toISOString();
}

function json(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data, null, 2), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(init?.headers ?? {})
    }
  });
}

function textError(message: string, status = 400): Response {
  return json({ error: message }, { status });
}

function createDefaultSession(sessionId: string): SessionData {
  const timestamp = nowIso();
  return {
    sessionId,
    createdAt: timestamp,
    updatedAt: timestamp,
    messages: [],
    memory: null,
    workflow: {
      instanceId: "",
      status: "idle",
      detail: "No workflow has run yet.",
      updatedAt: timestamp
    }
  };
}

function normalizeList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, 6);
}

function normalizeMemoryExtraction(raw: unknown): MemorySummary {
  const record = typeof raw === "object" && raw ? (raw as Record<string, unknown>) : {};
  return {
    summary:
      typeof record.summary === "string" && record.summary.trim().length > 0
        ? record.summary.trim()
        : "The assistant has not extracted a durable summary yet.",
    preferences: normalizeList(record.preferences),
    goals: normalizeList(record.goals),
    constraints: normalizeList(record.constraints),
    actionItems: normalizeList(record.actionItems),
    updatedAt: nowIso()
  };
}

function extractAiText(response: unknown): string {
  if (typeof response === "string") {
    return response.trim();
  }

  if (response && typeof response === "object") {
    const record = response as Record<string, unknown>;
    if (typeof record.response === "string") {
      return record.response.trim();
    }
  }

  return "I could not generate a response for that request.";
}

function buildChatMessages(session: SessionData): Array<{ role: ChatRole; content: string }> {
  const context = session.messages.slice(-MAX_CONTEXT_MESSAGES).map((message) => ({
    role: message.role,
    content: message.content
  }));

  const memoryBlock = session.memory
    ? [
        `Summary: ${session.memory.summary}`,
        `Goals: ${session.memory.goals.join(", ") || "none recorded"}`,
        `Preferences: ${session.memory.preferences.join(", ") || "none recorded"}`,
        `Constraints: ${session.memory.constraints.join(", ") || "none recorded"}`
      ].join("\n")
    : "No durable memory has been extracted yet.";

  return [
    {
      role: "system",
      content: `${CHAT_SYSTEM_PROMPT}\n\nKnown memory:\n${memoryBlock}`
    },
    ...context
  ];
}

function buildMemoryTranscript(session: SessionData): string {
  return session.messages
    .slice(-16)
    .map((message) => `${message.role.toUpperCase()}: ${message.content}`)
    .join("\n");
}

function shouldRunWorkflow(session: SessionData): boolean {
  const userMessages = session.messages.filter((message) => message.role === "user").length;
  return userMessages > 0 && userMessages % 4 === 0;
}

function getSessionStub(env: Env, sessionId: string): DurableObjectStub {
  const id = env.CHAT_SESSIONS.idFromName(sessionId);
  return env.CHAT_SESSIONS.get(id);
}

async function readSession(stub: DurableObjectStub, sessionId: string): Promise<SessionData> {
  const response = await stub.fetch(`https://session.internal/state?sessionId=${encodeURIComponent(sessionId)}`);
  if (!response.ok) {
    throw new Error("Unable to load session state.");
  }
  return (await response.json()) as SessionData;
}

async function callSession(
  stub: DurableObjectStub,
  sessionId: string,
  path: string,
  body: unknown
): Promise<SessionData> {
  const response = await stub.fetch(`https://session.internal${path}?sessionId=${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new Error(`Session operation failed for ${path}.`);
  }

  return (await response.json()) as SessionData;
}

export class ChatSession {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("sessionId")?.trim() || this.state.id.toString();

    if (request.method === "GET" && url.pathname === "/state") {
      return json(await this.loadSession(sessionId));
    }

    if (request.method === "POST" && url.pathname === "/append-message") {
      const body = (await request.json()) as { role?: ChatRole; content?: string };
      if (!body.role || !body.content?.trim()) {
        return textError("A role and message content are required.");
      }

      const session = await this.loadSession(sessionId);
      session.messages.push({
        role: body.role,
        content: body.content.trim(),
        timestamp: nowIso()
      });
      session.updatedAt = nowIso();
      await this.saveSession(session);
      return json(session);
    }

    if (request.method === "POST" && url.pathname === "/workflow-status") {
      const body = (await request.json()) as {
        instanceId?: string;
        status?: WorkflowSnapshot["status"];
        detail?: string;
      };
      const session = await this.loadSession(sessionId);
      session.workflow = {
        instanceId: body.instanceId ?? session.workflow?.instanceId ?? "",
        status: body.status ?? "queued",
        detail: body.detail?.trim() || "Workflow state updated.",
        updatedAt: nowIso()
      };
      session.updatedAt = nowIso();
      await this.saveSession(session);
      return json(session);
    }

    if (request.method === "POST" && url.pathname === "/memory") {
      const body = (await request.json()) as Partial<MemorySummary> & { instanceId?: string };
      const session = await this.loadSession(sessionId);
      session.memory = normalizeMemoryExtraction(body);
      session.workflow = {
        instanceId: body.instanceId ?? session.workflow?.instanceId ?? "",
        status: "complete",
        detail: "Memory summary refreshed from the workflow.",
        updatedAt: nowIso()
      };
      session.updatedAt = nowIso();
      await this.saveSession(session);
      return json(session);
    }

    return textError("Not found.", 404);
  }

  private async loadSession(sessionId: string): Promise<SessionData> {
    const stored = await this.state.storage.get<SessionData>("session");
    if (stored) {
      return stored;
    }

    const initial = createDefaultSession(sessionId);
    await this.saveSession(initial);
    return initial;
  }

  private async saveSession(session: SessionData): Promise<void> {
    await this.state.storage.put("session", session);
  }
}

export class MemoryRefreshWorkflow extends WorkflowEntrypoint<Env, MemoryRefreshParams> {
  async run(event: WorkflowEvent<MemoryRefreshParams>, step: WorkflowStep): Promise<MemorySummary> {
    const stub = getSessionStub(this.env, event.payload.sessionId);

    await step.do("mark workflow running", async () => {
      await callSession(stub, event.payload.sessionId, "/workflow-status", {
        instanceId: event.instanceId,
        status: "running",
        detail: `Memory refresh started (${event.payload.trigger}).`
      });
      return true;
    });

    const session = await step.do("load session state", async () => {
      return await readSession(stub, event.payload.sessionId);
    });

    const extraction = await step.do(
      "extract durable memory",
      { retries: { limit: 2, delay: "4 seconds", backoff: "linear" } },
      async () => {
        const response = await this.env.AI.run(MODEL, {
          messages: [
            { role: "system", content: MEMORY_SYSTEM_PROMPT },
            {
              role: "user",
              content: [
                `Session ID: ${session.sessionId}`,
                `Created: ${session.createdAt}`,
                "Conversation:",
                buildMemoryTranscript(session)
              ].join("\n\n")
            }
          ],
          response_format: { type: "json_object" },
          max_tokens: 500,
          temperature: 0.2
        });

        const text = extractAiText(response);
        try {
          return normalizeMemoryExtraction(JSON.parse(text));
        } catch {
          return normalizeMemoryExtraction({ summary: text });
        }
      }
    );

    await step.do("persist durable memory", async () => {
      await callSession(stub, event.payload.sessionId, "/memory", {
        ...extraction,
        instanceId: event.instanceId
      });
      return true;
    });

    return extraction;
  }
}

async function handleSessionRequest(request: Request, env: Env): Promise<Response> {
  const sessionId = new URL(request.url).searchParams.get("sessionId")?.trim();
  if (!sessionId) {
    return textError("sessionId is required.");
  }

  const stub = getSessionStub(env, sessionId);
  return json(await readSession(stub, sessionId));
}

async function startMemoryWorkflow(env: Env, sessionId: string, trigger: MemoryRefreshParams["trigger"]) {
  const instance = await env.MEMORY_WORKFLOW.create({
    id: `${sessionId}:${Date.now()}`,
    params: {
      sessionId,
      trigger,
      requestedAt: nowIso()
    }
  });

  const stub = getSessionStub(env, sessionId);
  await callSession(stub, sessionId, "/workflow-status", {
    instanceId: instance.id,
    status: "queued",
    detail: `Workflow queued from a ${trigger} trigger.`
  });

  return instance;
}

async function handleMemoryRefresh(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as { sessionId?: string };
  const sessionId = body.sessionId?.trim();
  if (!sessionId) {
    return textError("sessionId is required.");
  }

  const instance = await startMemoryWorkflow(env, sessionId, "manual");
  return json({ ok: true, workflowInstanceId: instance.id });
}

async function handleChatRequest(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as { sessionId?: string; message?: string };
  const sessionId = body.sessionId?.trim();
  const message = body.message?.trim();

  if (!sessionId || !message) {
    return textError("sessionId and message are required.");
  }

  const stub = getSessionStub(env, sessionId);
  await callSession(stub, sessionId, "/append-message", { role: "user", content: message });
  const sessionBeforeReply = await readSession(stub, sessionId);

  const aiResponse = await env.AI.run(MODEL, {
    messages: buildChatMessages(sessionBeforeReply),
    max_tokens: 700,
    temperature: 0.65
  });

  const reply = extractAiText(aiResponse);
  const updatedSession = await callSession(stub, sessionId, "/append-message", {
    role: "assistant",
    content: reply
  });

  let workflowInstanceId: string | null = null;
  if (shouldRunWorkflow(updatedSession)) {
    const instance = await startMemoryWorkflow(env, sessionId, "auto");
    workflowInstanceId = instance.id;
  }

  return json({
    ok: true,
    reply,
    workflowInstanceId,
    session: updatedSession
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (request.method === "GET" && url.pathname === "/api/session") {
        return await handleSessionRequest(request, env);
      }

      if (request.method === "POST" && url.pathname === "/api/chat") {
        return await handleChatRequest(request, env);
      }

      if (request.method === "POST" && url.pathname === "/api/memory/refresh") {
        return await handleMemoryRefresh(request, env);
      }

      return env.ASSETS.fetch(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unexpected error";
      return textError(message, 500);
    }
  }
} satisfies ExportedHandler<Env>;
