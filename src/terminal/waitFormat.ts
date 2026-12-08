/** Turns wait results into the compact text wait_for_sessions returns. Not responsible for producing them (PaneWaiter). */

import { compactOutput } from "./paneOutput.js";
import type { WaitResult } from "./PaneWaiter.js";

type Labels = Map<string, string> | undefined;

const MS_PER_MINUTE = 60_000;
const STUCK_STATES = ["model-unavailable", "unsent", "exited"];

/**
 * A summary line, then per pane (news first) one compact JSON line of its
 * status followed, if it has output, by the output as raw text: the JSON line
 * says `lines: N`, and the next N lines are the output. Raw text is shorter
 * than a JSON string (no \n, \" or \u escapes).
 */
export function formatWaitResults(results: WaitResult[], tool: string, labels?: Labels): string {
  const hasNews = (result: WaitResult) => Boolean(result.needsApproval || result.error || (result.settled && !result.unchanged));
  const newsFirst = [...results].sort((a, b) => Number(hasNews(b)) - Number(hasNews(a)));
  return `${summarize(results, tool, labels)}\n${newsFirst.map(result => paneBlock(result, labels)).join("\n")}`;
}

/** Only what the next step needs: who, state, flags that aren't the usual case, and the new output without the agent UI's chrome. */
function paneBlock(result: WaitResult, labels: Labels): string {
  const label = labels?.get(result.sessionId);
  const output = result.output && !result.unchanged ? compactOutput(result.output) : "";
  const header = JSON.stringify({
    ...(label && label !== result.sessionId ? { label } : {}),
    sessionId: result.sessionId,
    ...(result.state ? { state: result.state } : {}),
    ...(result.reason && (!result.unchanged || result.otherTab) ? { reason: result.reason } : {}),
    ...(result.confidence ? { confidence: result.confidence } : {}),
    ...(result.settled ? {} : { settled: false }),
    ...(result.unchanged ? { unchanged: true } : {}),
    ...(result.interrupted ? { interrupted: true } : {}),
    ...(result.needsApproval ? { needsApproval: true, approvalPrompt: result.approvalPrompt } : {}),
    ...(result.approvalPendingMs ? { approvalPendingMinutes: Math.round(result.approvalPendingMs / (MS_PER_MINUTE / 10)) / 10 } : {}),
    ...(result.approvalAnswered ? { approvalAnswered: true } : {}),
    ...(result.looksScrolled ? { looksScrolled: true } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(output ? { lines: output.split("\n").length } : {}),
  });
  return output ? `${header}\n${output}` : header;
}

function summarize(results: WaitResult[], tool: string, labels: Labels): string {
  const nameOf = (result: WaitResult) => labels?.get(result.sessionId) ?? result.sessionId;
  const count = (matches: (result: WaitResult) => unknown) => results.filter(matches).length;

  const counts = [`${count(result => result.settled)} of ${results.length} settled`];
  const withNews = count(result => result.settled && !result.unchanged);
  if (withNews) counts.push(`${withNews} with news`);
  if (count(result => result.unchanged)) counts.push(`${count(result => result.unchanged)} unchanged since you last looked`);
  if (count(result => result.interrupted)) counts.push(`${count(result => result.interrupted)} still being watched when another had news`);
  let summary = `${counts.join(", ")}.`;

  const waitingOnApproval = results.filter(result => result.needsApproval).map(nameOf);
  if (waitingOnApproval.length) {
    const stale = results.filter(result => result.approvalPendingMs).map(nameOf);
    const longestMinutes = Math.round(Math.max(...results.map(result => result.approvalPendingMs ?? 0)) / MS_PER_MINUTE);
    summary += stale.length
      ? ` Still waiting on a permission or trust prompt after ${longestMinutes} minutes: ${stale.join(", ")}. Remind the user which pane and what it asks; don't answer it yourself.`
      : ` Waiting on a permission or trust prompt: ${waitingOnApproval.join(", ")}. Tell the user which pane and what it asks (don't answer it yourself), then call ${tool} again with waitThroughApprovals: true to keep watching while they answer.`;
  }
  const stuck = results.filter(result => STUCK_STATES.includes(result.state ?? "")).map(result => `${nameOf(result)} (${result.state})`);
  if (stuck.length) summary += ` Not able to work until you act: ${stuck.join(", ")}; see each one's reason.`;

  const scrolled = results.filter(result => result.looksScrolled).map(result => result.sessionId);
  if (scrolled.length) {
    summary += ` ${scrolled.join(", ")} look scrolled up (a "Jump to bottom" hint is showing), so their output may be old: send_keys ["End"] and read again.`;
  }
  return summary;
}
