import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";

export interface ProferWorkspace {
  id: string;
  slug: string;
  name?: string;
  rootPath?: string;
  archived?: boolean;
  isDeleted?: boolean;
}

export interface ProferSession {
  id: string;
  workspaceId: string;
  title?: string;
  updatedAt: number;
  archived?: boolean;
  draft?: boolean;
}

export interface ProferMessage {
  type?: string;
  uuid?: string;
  _partial?: boolean;
  _provenance?: { messageId?: string; runId?: string };
  message?: { content?: Array<{ type: string; text?: string }> };
}

export interface ProferRuntimeEvent {
  type?: string;
  sessionId?: string;
  runId?: string;
  outcomeStatus?: string;
  stopReason?: string;
  error?: string;
}

export interface ProferEventPayload {
  kind?: string;
  message?: ProferMessage;
  event?: ProferRuntimeEvent;
  runId?: string;
}

export interface ProferStreamFrame {
  type?: string;
  sessionId?: string;
  payload?: ProferEventPayload & ProferRuntimeEvent;
}

export function parseSseDataLine(line: string): ProferStreamFrame | undefined {
  const normalized = line.trim();
  if (!normalized.startsWith("data: ")) return undefined;
  return JSON.parse(normalized.slice(6)) as ProferStreamFrame;
}

interface CoreOwnerFile {
  port: number;
  token: string;
  coreId: string;
}

function configDir(): string {
  return process.env.PROFER_CONFIG_DIR?.trim() || join(homedir(), ".profer");
}

async function readOwner(): Promise<CoreOwnerFile> {
  const text = await readFile(join(configDir(), ".core-owner.json"), "utf8");
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Profer Core owner file");
  const owner = value as Partial<CoreOwnerFile>;
  if (typeof owner.port !== "number" || typeof owner.token !== "string" || typeof owner.coreId !== "string") {
    throw new Error("Invalid Profer Core owner file");
  }
  return { port: owner.port, token: owner.token, coreId: owner.coreId };
}

export async function connectProferCore(): Promise<ProferCoreClient> {
  const owner = await readOwner();
  const baseUrl = `http://127.0.0.1:${owner.port}`;
  const headers = { authorization: `Bearer ${owner.token}` };
  const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers ?? {}) },
    });
    if (!response.ok) throw new Error(`Profer Core ${response.status}: ${await response.text()}`);
    return response;
  };
  const json = async <T>(path: string, init?: RequestInit): Promise<T> =>
    (await request(path, init)).json() as Promise<T>;
  return new ProferCoreClient(json, request);
}

export class ProferCoreClient {
  private readonly json: <T>(path: string, init?: RequestInit) => Promise<T>;
  private readonly request: (path: string, init?: RequestInit) => Promise<Response>;

  constructor(
    json: <T>(path: string, init?: RequestInit) => Promise<T>,
    request: (path: string, init?: RequestInit) => Promise<Response>,
  ) {
    this.json = json;
    this.request = request;
  }

  async listWorkspaces(): Promise<ProferWorkspace[]> {
    return (await this.json<{ workspaces: ProferWorkspace[] }>("/workspaces")).workspaces;
  }

  async listSessions(): Promise<ProferSession[]> {
    return (await this.json<{ sessions: ProferSession[] }>("/sessions?includeArchived=0")).sessions;
  }

  async createSession(workspaceId: string): Promise<ProferSession> {
    return this.json<ProferSession>("/sessions/configured", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId, runtime: "pi" }),
    });
  }

  async listMessages(sessionId: string): Promise<ProferMessage[]> {
    return (await this.json<{ messages: ProferMessage[] }>(`/sessions/${encodeURIComponent(sessionId)}/messages`)).messages;
  }

  async openEvents(sessionId: string, signal: AbortSignal): Promise<AsyncGenerator<ProferStreamFrame>> {
    const response = await this.request(`/sessions/${encodeURIComponent(sessionId)}/events`, { signal });
    if (!response.body) throw new Error("Profer Core did not return an event stream");
    const events = this.readEvents(response.body);
    const ready = await events.next();
    if (ready.done || ready.value.type !== "ready" || ready.value.sessionId !== sessionId) {
      throw new Error("Profer Core event stream was not ready");
    }
    return events;
  }

  async send(sessionId: string, text: string, signal: AbortSignal): Promise<void> {
    await this.request(`/sessions/${encodeURIComponent(sessionId)}/messages`, {
      signal,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: text }),
    });
  }

  async stop(sessionId: string): Promise<void> {
    await this.request(`/sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST" });
  }

  private async *readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ProferStreamFrame> {
    let buffer = "";
    for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        const frame = parseSseDataLine(line);
        if (frame) yield frame;
        newline = buffer.indexOf("\n");
      }
    }
    const frame = parseSseDataLine(buffer);
    if (frame) yield frame;
  }
}
