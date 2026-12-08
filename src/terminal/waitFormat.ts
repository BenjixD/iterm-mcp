/** Turns wait results into the compact text wait_for_sessions returns. Not responsible for producing them (PaneWaiter). */

import { compactOutput } from "./paneOutput.js";
import type { WaitResult } from "./PaneWaiter.js";

/**
 * A wait result as text: one summary line, then per pane (news first) one
 * compact JSON line of its status and, if it has output, the output as raw
 * text: the JSON line says `lines: N`, and the next N lines are the output.
 * Raw text is shorter than a JSON string (no \n, \" or \u escapes).
 */
export function formatWaitResults(results: WaitResult[], tool: string, labels?: Map<string, string>): string {
  const news = (r: WaitResult) => Boolean(r.needsApproval || r.error || (r.settled && !r.unchanged));
  const ordered = [...results].sort((a, b) => Number(news(b)) - Number(news(a)));
  // Only what the next step needs: who, state, flags that aren't the
  // usual case, and the new output without the agent UI's chrome.
  const lines = ordered.map(r => {
    const label = labels?.get(r.sessionId);
    const output = r.output && !r.unchanged ? compactOutput(r.output) : "";
    const header = JSON.stringify({
      ...(label && label !== r.sessionId ? { label } : {}),
      sessionId: r.sessionId,
      ...(r.state ? { state: r.state } : {}),
      ...(r.reason && (!r.unchanged || r.otherTab) ? { reason: r.reason } : {}),
      ...(r.confidence ? { confidence: r.confidence } : {}),
      ...(r.settled ? {} : { settled: false }),
      ...(r.unchanged ? { unchanged: true } : {}),
      ...(r.interrupted ? { interrupted: true } : {}),
      ...(r.needsApproval ? { needsApproval: true, approvalPrompt: r.approvalPrompt } : {}),
      ...(r.approvalPendingMs ? { approvalPendingMinutes: Math.round(r.approvalPendingMs / 6_000) / 10 } : {}),
      ...(r.approvalAnswered ? { approvalAnswered: true } : {}),
      ...(r.looksScrolled ? { looksScrolled: true } : {}),
      ...(r.error ? { error: r.error } : {}),
      ...(output ? { lines: output.split("\n").length } : {}),
    });
    return output ? `${header}\n${output}` : header;
  });

  const count = (f: (r: WaitResult) => unknown) => results.filter(f).length;
  const parts = [`${count(r => r.settled)} of ${results.length} settled`];
  const withNews = count(r => r.settled && !r.unchanged);
  if (withNews) parts.push(`${withNews} with news`);
  if (count(r => r.unchanged)) parts.push(`${count(r => r.unchanged)} unchanged since you last looked`);
  if (count(r => r.interrupted)) parts.push(`${count(r => r.interrupted)} still being watched when another had news`);
  let summary = `${parts.join(", ")}.`;

  const approvals = results.filter(r => r.needsApproval).map(r => labels?.get(r.sessionId) ?? r.sessionId);
  if (approvals.length) {
    const stale = results.filter(r => r.approvalPendingMs).map(r => labels?.get(r.sessionId) ?? r.sessionId);
    summary += stale.length
      ? ` Still waiting on a permission or trust prompt after ${Math.round(Math.max(...results.map(r => r.approvalPendingMs ?? 0)) / 60_000)} minutes: ${stale.join(", ")}. Remind the user which pane and what it asks; don't answer it yourself.`
      : ` Waiting on a permission or trust prompt: ${approvals.join(", ")}. Tell the user which pane and what it asks (don't answer it yourself), then call ${tool} again with waitThroughApprovals: true to keep watching while they answer.`;
  }
  const stuck = results.filter(r => r.state === "model-unavailable" || r.state === "unsent" || r.state === "exited").map(r => `${labels?.get(r.sessionId) ?? r.sessionId} (${r.state})`);
  if (stuck.length) {
    summary += ` Not able to work until you act: ${stuck.join(", ")}; see each one's reason.`;
  }
  const scrolled = results.filter(r => r.looksScrolled).map(r => r.sessionId);
  if (scrolled.length) {
    summary += ` ${scrolled.join(", ")} look scrolled up (a "Jump to bottom" hint is showing), so their output may be old: send_keys ["End"] and read again.`;
  }
  return `${summary}\n${lines.join("\n")}`;
}
