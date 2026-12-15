/** Turns wait results into the compact text wait_for_sessions returns. Not responsible for producing them (PaneWaiter). */

import type { WaitResult } from "./PaneWaiter.js";

/**
 * A summary line, then per pane one compact JSON line of its status followed,
 * if it has output, by the output as raw text: the JSON line says `lines: N`,
 * and the next N lines are the output. Raw text is shorter than a JSON string
 * (no \n, \" or \u escapes).
 */
export function formatWaitResults(results: WaitResult[]): string {
  const settled = results.filter(result => result.settled).length;
  const interrupted = results.filter(result => result.interrupted).length;
  const counts = [`${settled} of ${results.length} settled`];
  if (interrupted) counts.push(`${interrupted} still being watched when another settled`);
  return `${counts.join(", ")}.\n${results.map(paneBlock).join("\n")}`;
}

function paneBlock(result: WaitResult): string {
  const output = result.output ?? "";
  const header = JSON.stringify({
    sessionId: result.sessionId,
    ...(result.settled ? {} : { settled: false }),
    ...(result.interrupted ? { interrupted: true } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(output ? { lines: output.split("\n").length } : {}),
  });
  return output ? `${header}\n${output}` : header;
}
