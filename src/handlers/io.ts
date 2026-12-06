import CommandExecutor from "../CommandExecutor.js";
import TtyOutputReader from "../TtyOutputReader.js";
import { writeToTerminalReply } from "../WriteResult.js";
import SendControlCharacter from "../SendControlCharacter.js";
import SessionManager from "../SessionManager.js";
import { normalizeSessionId, ownSessionId } from "../ItermScript.js";
import ProjectStore from "../ProjectStore.js";
import { markMessage, senderMarkFor } from "../Sender.js";
import AgentPanes, { exitedError } from "../AgentPanes.js";
import SessionIO from "../SessionIO.js";
import { readPaneText } from "../Replies.js";
import { formatWaitResults } from "../WaitFormat.js";
import { Handler, agentPaneIds, clamp, markOtherTabs, optionalString, text } from "./shared.js";

export const writeToTerminal: Handler = async (args) => {
  let executor = new CommandExecutor();
  const sessionId = normalizeSessionId(args.sessionId);
  // Text for an agent in a project gets the same sender marker as send_to_sessions.
  const command = markMessage(
    String(args.command),
    sessionId ? senderMarkFor(sessionId) : null
  );
  if (sessionId) {
    const agent = new ProjectStore().list().flatMap(p => p.sessions).find(s => s.sessionId === sessionId && s.kind === "agent");
    if (agent && await new AgentPanes().exited(sessionId)) throw new Error(exitedError(agent.label));
  }
  const beforeCommandBuffer = await TtyOutputReader.retrieveBuffer(sessionId);
  const afterCommandBuffer = await executor.executeCommand(command, sessionId);

  return {
    content: [{
      type: "text",
      text: writeToTerminalReply(beforeCommandBuffer, afterCommandBuffer)
    }]
  };
};

export const readTerminalOutput: Handler = async (args) => {
  const linesOfOutput = Number(args.linesOfOutput) || 25
  const sessionId = normalizeSessionId(args.sessionId);
  const { text: tidy, scrolled } = await readPaneText(linesOfOutput, sessionId)
  const output = scrolled
    ? `${tidy}\n[iterm-mcp: "Jump to bottom" is showing, so the pane is scrolled up and this may be old. send_keys ["End"] and read again.]`
    : tidy

  return {
    content: [{
      type: "text",
      text: output
    }]
  };
};

export const sendControlCharacter: Handler = async (args) => {
  const ttyControl = new SendControlCharacter();
  const letter = String(args.letter);
  const sessionId = normalizeSessionId(args.sessionId);
  await ttyControl.send(letter, sessionId);
  
  return {
    content: [{
      type: "text",
      text: `Sent Control-${letter.toUpperCase()}.`
    }]
  };
};

export const sendToSessions: Handler = async (args) => {
  const messages = Array.isArray(args.messages) ? args.messages : [];
  const store = new ProjectStore();
  const marks = new Map<string, string>();
  const results = await new SessionIO().send(
    messages.map((m: any) => {
      const sessionId = String(m?.sessionId ?? "");
      const mark = senderMarkFor(sessionId, store);
      if (mark) marks.set(sessionId, mark.sender);
      return { sessionId, text: markMessage(String(m?.text ?? ""), mark) };
    }),
    { collapseNewlines: args.collapseNewlines !== false, agentPanes: agentPaneIds(store) }
  );
  const sent = results.filter(r => r.ok).length;
  const unsent = results.filter(r => r.possiblyUnsent).map(r => r.sessionId);
  const warning = unsent.length
    ? ` Warning: in ${unsent.join(", ")} the message still shows at the bottom of the pane, so it may be sitting unsent in the prompt. Read those panes; if the text is in the input box, send_keys ["Enter"] there.`
    : "";
  const markedAs = [...new Set(marks.values())];
  const markNote = markedAs.length ? ` Marked "[from ${markedAs.join(", ")}]" for agents.` : "";
  const notable = results.filter(r => !r.ok || r.collapsed || r.possiblyUnsent);
  return text(`Sent to ${sent} of ${results.length} session(s).${markNote} Use wait_for_sessions to collect replies.${warning}${notable.length ? `\n${JSON.stringify(notable)}` : ""}`);
};

export const sendKeys: Handler = async (args) => {
  const sessionId = normalizeSessionId(args.sessionId);
  if (!sessionId) throw new Error("sessionId is required");
  const keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
  await new SessionIO().sendKeys(sessionId, keys);
  return text(`Pressed ${keys.join(", ")}.`);
};

export const waitForSessions: Handler = async (args) => {
  const results = await new SessionIO().wait({
    sessionIds: Array.isArray(args.sessionIds) ? args.sessionIds.map(String) : [],
    timeoutMs: clamp(args.timeoutSeconds, 120, 1, 600) * 1000,
    settleMs: clamp(args.settleSeconds, 3, 1, 60) * 1000,
    outputLines: clamp(args.outputLines, 25, 1, 200),
    returnOnApproval: args.returnOnApproval !== false,
    waitThroughApprovals: args.waitThroughApprovals === true,
    maxApprovalWaitMs: clamp(args.maxApprovalWaitSeconds, 180, 10, 3600) * 1000,
    returnWhen: args.returnWhen === "any" ? "any" : "all",
    newOnly: args.newOnly !== false,
    agentPanes: agentPaneIds(),
  });
  await markOtherTabs(results);
  return text(formatWaitResults(results, "wait_for_sessions"));
};

export const watchProject: Handler = async (args) => {
  const store = new ProjectStore();
  const ids = [
    ...(optionalString(args.projectId) ? [String(args.projectId)] : []),
    ...(Array.isArray(args.projectIds) ? args.projectIds.map(String) : []),
  ];
  const extra = Array.isArray(args.sessionIds) ? args.sessionIds.map((v: unknown) => normalizeSessionId(v)).filter((v: string | undefined): v is string => Boolean(v)) : [];
  if (ids.length === 0 && extra.length === 0) throw new Error("Pass projectId, projectIds or sessionIds");
  const projects = [...new Set(ids)].map(id => store.requireProject(id));
  const live = new Set((await new SessionManager().listSessions()).map(s => s.sessionId));
  const self = ownSessionId();
  const labels = new Map<string, string>();
  for (const p of projects) {
    for (const s of p.sessions) {
      if (s.kind === "agent" && live.has(s.sessionId) && s.sessionId !== self) labels.set(s.sessionId, projects.length > 1 ? `${p.id}/${s.label}` : s.label);
    }
  }
  for (const id of extra) if (!labels.has(id) && id !== self) labels.set(id, id);
  if (labels.size === 0) return text(`No live agent panes to watch in ${projects.map(p => p.id).join(", ") || "the given sessions"}.`);
  const results = await new SessionIO().wait({
    sessionIds: [...labels.keys()],
    timeoutMs: clamp(args.timeoutSeconds, 60, 1, 600) * 1000,
    outputLines: clamp(args.outputLines, 15, 1, 200),
    waitThroughApprovals: args.waitThroughApprovals === true,
    maxApprovalWaitMs: clamp(args.maxApprovalWaitSeconds, 180, 10, 3600) * 1000,
    returnWhen: "any",
    agentPanes: agentPaneIds(store),
  });
  await markOtherTabs(results);
  return text(formatWaitResults(results, "watch_project", labels));
};
