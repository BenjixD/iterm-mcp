// Handlers that read from, type into and wait on panes.
import { ControlCharacterSender, formatWaitResults, normalizeSessionId, SessionIO, TerminalReader, TerminalWriter, writeToTerminalReply } from '../../terminal/index.js';
import { paneTextReply } from "../replies.js";
import { requireSessionId } from "./args.js";
import { clamp } from '../../shared/index.js';
import { Handler, text } from "./shared.js";

export const writeToTerminal: Handler = async (args) => {
  const sessionId = normalizeSessionId(args.sessionId);
  const beforeCommandBuffer = await TerminalReader.retrieveBuffer(sessionId);
  const afterCommandBuffer = await new TerminalWriter().executeCommand(String(args.command), sessionId);
  return text(writeToTerminalReply(beforeCommandBuffer, afterCommandBuffer));
};

export const readTerminalOutput: Handler = async (args) => {
  const linesOfOutput = Number(args.linesOfOutput) || 25;
  return text(paneTextReply(await TerminalReader.call(linesOfOutput, normalizeSessionId(args.sessionId))));
};

export const sendControlCharacter: Handler = async (args) => {
  const letter = String(args.letter);
  await new ControlCharacterSender().send(letter, normalizeSessionId(args.sessionId));
  return text(`Sent Control-${letter.toUpperCase()}.`);
};

export const sendToSessions: Handler = async (args) => {
  const messages = Array.isArray(args.messages) ? args.messages : [];
  const results = await new SessionIO().send(
    messages.map((m: { sessionId?: unknown; text?: unknown } | null) => ({ sessionId: String(m?.sessionId ?? ""), text: String(m?.text ?? "") })),
    { collapseNewlines: args.collapseNewlines !== false }
  );
  const sent = results.filter(r => r.ok).length;
  const notable = results.filter(r => !r.ok || r.collapsed);
  return text(`Sent to ${sent} of ${results.length} session(s). Use wait_for_sessions to collect replies.${notable.length ? `\n${JSON.stringify(notable)}` : ""}`);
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
    outputLines: clamp(args.outputLines, 0, 0, 200),
    returnWhen: args.returnWhen === "any" ? "any" : "all",
  });
  return text(formatWaitResults(results));
};
