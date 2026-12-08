#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { Container, Editor, Markdown, ProcessTerminal, ScrollView, Text, TuiAltScreen, VStack, type MarkdownTheme } from "@earendil-works/pi-tui";
import { connectProferCore, type ProferCoreClient, type ProferEventPayload, type ProferSession, type ProferStreamFrame, type ProferWorkspace } from "./core-client.ts";

const editorTheme = {
  borderColor: (text: string) => `\u001b[90m${text}\u001b[0m`,
  selectList: {
    selectedPrefix: (text: string) => `\u001b[36m${text}\u001b[0m`,
    selectedText: (text: string) => `\u001b[36m${text}\u001b[0m`,
    description: (text: string) => `\u001b[90m${text}\u001b[0m`,
    scrollInfo: (text: string) => `\u001b[90m${text}\u001b[0m`,
    noMatch: (text: string) => `\u001b[31m${text}\u001b[0m`,
  },
};

const markdownTheme: MarkdownTheme = {
  heading: (text) => `\u001b[1m${text}\u001b[0m`,
  link: (text) => `\u001b[36m${text}\u001b[0m`,
  linkUrl: (text) => `\u001b[90m${text}\u001b[0m`,
  code: (text) => `\u001b[33m${text}\u001b[0m`,
  codeBlock: (text) => text,
  codeBlockBorder: (text) => `\u001b[90m${text}\u001b[0m`,
  quote: (text) => `\u001b[90m${text}\u001b[0m`,
  quoteBorder: (text) => `\u001b[90m${text}\u001b[0m`,
  hr: (text) => `\u001b[90m${text}\u001b[0m`,
  listBullet: (text) => `\u001b[36m${text}\u001b[0m`,
  bold: (text) => `\u001b[1m${text}\u001b[0m`,
  italic: (text) => `\u001b[3m${text}\u001b[0m`,
  strikethrough: (text) => `\u001b[9m${text}\u001b[0m`,
  underline: (text) => `\u001b[4m${text}\u001b[0m`,
};

function workspaceForCwd(workspaces: ProferWorkspace[]): ProferWorkspace | undefined {
  const cwd = process.cwd();
  return workspaces
    .filter((workspace) => workspace.rootPath && (cwd === workspace.rootPath || cwd.startsWith(`${workspace.rootPath}/`)))
    .sort((a, b) => (b.rootPath?.length ?? 0) - (a.rootPath?.length ?? 0))[0];
}

async function chooseSession(core: ProferCoreClient): Promise<ProferSession> {
  const workspaces = (await core.listWorkspaces()).filter((workspace) => !workspace.archived && !workspace.isDeleted);
  const workspace = workspaceForCwd(workspaces) ?? workspaces.find((item) => item.slug === "default");
  if (!workspace) throw new Error("No Profer workspace matches the current directory; use a Profer workspace first");
  const latest = (await core.listSessions())
    .filter((session) => session.workspaceId === workspace.id && !session.archived && !session.draft)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return latest ?? core.createSession(workspace.id);
}

function assistantText(payload: ProferEventPayload): { id: string; type: string; text: string } | undefined {
  const message = payload.message;
  const text = message?.message?.content?.filter((item) => item.type === "text").map((item) => item.text ?? "").join("") ?? "";
  if (!message || (message.type !== "assistant" && message.type !== "user")) return undefined;
  return { id: message.uuid ?? message._provenance?.messageId ?? "assistant", type: message.type, text };
}

async function run(): Promise<void> {
  const core = await connectProferCore();
  const session = await chooseSession(core);
  const tui = new TuiAltScreen(new ProcessTerminal(), true, join(homedir(), ".profer", "logs"));
  const transcript = new Container();
  const assistantMessages = new Map<string, Markdown>();
  const editor = new Editor(tui, editorTheme, { paddingX: 1 });
  const footer = new Text(`Profer Core · ${session.id.slice(0, 8)} · Ctrl-C stops the current run`, 1, 0);
  const root = new VStack([
    { component: new ScrollView(transcript, { follow: "end", primary: true }), basis: 0, grow: 1, minSize: 1 },
    { component: editor, basis: "auto", shrink: 0, minSize: 1 },
    { component: footer, basis: "auto", shrink: 0, minSize: 1 },
  ]);
  tui.setLayoutRoot(root);
  tui.setFocus(editor);

  let currentRun: AbortController | undefined;
  let running = false;
  const append = (component: Text | Markdown): void => {
    transcript.addChild(component);
    tui.requestRender();
  };
  const appendHistory = async (): Promise<void> => {
    for (const message of await core.listMessages(session.id)) {
      const text = message.message?.content?.filter((item) => item.type === "text").map((item) => item.text ?? "").join("");
      if (!text || message._partial) continue;
      if (message.type === "user") append(new Text(`\u001b[36m> ${text}\u001b[0m`, 1, 1));
      if (message.type === "assistant") append(new Markdown(text, 1, 1, markdownTheme));
    }
  };

  const submit = async (text: string): Promise<void> => {
    if (running || !text.trim()) return;
    running = true;
    editor.setText("");
    append(new Text(`\u001b[36m> ${text}\u001b[0m`, 1, 1));
    const controller = new AbortController();
    currentRun = controller;
    let events: AsyncGenerator<ProferStreamFrame> | undefined;
    try {
      events = await core.openEvents(session.id, controller.signal);
      await core.send(session.id, text, controller.signal);
      for await (const frame of events) {
        if (frame.sessionId !== session.id || !frame.payload) continue;
        const payload = frame.payload;
        const streamedMessage = payload.kind === "sdk_message" ? assistantText(payload) : undefined;
        if (streamedMessage?.type === "assistant" && streamedMessage.text) {
          const current = assistantMessages.get(streamedMessage.id);
          if (current) {
            current.setText(streamedMessage.text);
            tui.requestRender();
          } else {
            const assistant = new Markdown(streamedMessage.text, 1, 1, markdownTheme);
            assistantMessages.set(streamedMessage.id, assistant);
            append(assistant);
          }
        }
        if (streamedMessage?.type === "user" && streamedMessage.text) {
          append(new Text(`\u001b[36m> ${streamedMessage.text}\u001b[0m`, 1, 1));
        }
        const eventType = payload.kind === "profer_event" ? payload.event?.type : payload.type;
        if (eventType === "run_completed" || eventType === "runtime_finished") break;
      }
    } finally {
      controller.abort();
      await events?.return(undefined);
      if (currentRun === controller) currentRun = undefined;
      running = false;
    }
  };

  editor.onSubmit = (text) => { void submit(text).catch((error: unknown) => append(new Text(error instanceof Error ? error.message : String(error), 1, 1))); };
  tui.addInputListener((data) => {
    if (data !== "\u0003") return undefined;
    if (currentRun) {
      currentRun.abort();
      void core.stop(session.id).catch((error: unknown) => append(new Text(error instanceof Error ? error.message : String(error), 1, 1)));
    } else {
      tui.stop();
    }
    return { consume: true };
  });
  await appendHistory();
  tui.start();
}

run().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
