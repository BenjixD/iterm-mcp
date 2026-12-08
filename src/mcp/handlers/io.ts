// Handlers that read from, type into and wait on panes.
import TerminalWriter, { writeToTerminalReply } from "../../terminal/TerminalWriter.js";
import TerminalReader from "../../terminal/TerminalReader.js";
import ControlCharacterSender from "../../terminal/ControlCharacterSender.js";
import SessionManager from "../../terminal/SessionManager.js";
import { normalizeSessionId, callerSessionId } from "../../terminal/caller.js";
import { workersOf } from "../../projects/members.js";
import ProjectStore from "../../projects/ProjectStore.js";
import { markMessage, senderMarkFor } from "../../tasks/sender.js";
import AgentPanes, { exitedError } from "../../terminal/AgentPanes.js";
import SessionIO from "../../terminal/SessionIO.js";
import { readPaneText } from "../replies.js";
import { formatWaitResults } from "../../terminal/waitFormat.js";
import { requireSessionId } from "./args.js";
import { clamp, optionalString } from "../../shared/args.js";
import { sessionIdsOfAgents, markOtherTabs } from "./panes.js";
import { Handler, text } from "./shared.js";

export const writeToTerminal: Handler = async (args) => {
  const sessionId = normalizeSessionId(args.sessionId);
  // Text for an agent in a project gets the same sender marker as send_to_sessions.
  const command = markMessage(
    String(args.command),
    sessionId ? senderMarkFor(sessionId) : null
  );
  if (sessionId) {
    const agent = new ProjectStore().findMembership(sessionId)?.member;
    if (agent?.kind === "agent" && await new AgentPanes().exited(sessionId)) throw new Error(exitedError(agent.label));
  }
  const beforeCommandBuffer = await TerminalReader.retrieveBuffer(sessionId);
  const afterCommandBuffer = await new TerminalWriter().executeCommand(command, sessionId);
  return text(writeToTerminalReply(beforeCommandBuffer, afterCommandBuffer));
};

export const readTerminalOutput: Handler = async (args) => {
  const linesOfOutput = Number(args.linesOfOutput) || 25;
  const { text: tidy, scrolled } = await readPaneText(linesOfOutput, normalizeSessionId(args.sessionId));
  return text(scrolled
    ? `${tidy}\n[iterm-mcp: "Jump to bottom" is showing, so the pane is scrolled up and this may be old. send_keys ["End"] and read again.]`
    : tidy);
};

export const sendControlCharacter: Handler = async (args) => {
  const letter = String(args.letter);
  await new ControlCharacterSender().send(letter, normalizeSessionId(args.sessionId));
  return text(`Sent Control-${letter.toUpperCase()}.`);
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
    { collapseNewlines: args.collapseNewlines !== false, agentPanes: sessionIdsOfAgents(store) }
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
  const sessionId = requireSessionId(args);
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
    agentPanes: sessionIdsOfAgents(),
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
  const self = callerSessionId();
  const labels = new Map<string, string>();
  for (const p of projects) {
    for (const worker of workersOf(p)) {
      if (live.has(worker.sessionId) && worker.sessionId !== self) labels.set(worker.sessionId, projects.length > 1 ? `${p.id}/${worker.label}` : worker.label);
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
    agentPanes: sessionIdsOfAgents(store),
  });
  await markOtherTabs(results);
  return text(formatWaitResults(results, "watch_project", labels));
};
