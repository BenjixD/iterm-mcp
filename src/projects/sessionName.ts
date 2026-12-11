// The names agents get so their role shows at a glance: the iTerm pane, the opencode session title and Claude's --name.
import { type RoleKind, roleTitle } from './roleKind.js';

/** The project name is cut to this many characters in a name; the kind and label before it are what a narrow tab must keep. */
const MAX_PROJECT_CHARS = 28;

/** A project name cut at a word boundary to fit, with an ellipsis when it was cut. */
export function shortProjectName(name: string, max = MAX_PROJECT_CHARS): string {
  const clean = name.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const atWord = cut.lastIndexOf(' ');
  return `${(atWord >= max / 2 ? cut.slice(0, atWord) : cut).trimEnd()}…`;
}

/**
 * "<Kind>: <label> · <project>", e.g. "Developer: api-auth · Self-improve iterm-mcp".
 * Tabs cut names at the end, so the kind and the label come first; without a
 * project it is "<Kind>: <label>". It depends only on its inputs, so a
 * relaunched agent gets the same name.
 */
export function workerSessionName(input: { kind?: RoleKind; label: string; projectName?: string }): string {
  const project = input.projectName?.trim();
  return `${roleTitle(input.kind)}: ${input.label}${project ? ` · ${shortProjectName(project)}` : ''}`;
}

/** "Orchestrator: <project>". */
export function orchestratorSessionName(projectName: string): string {
  return `${roleTitle('orchestrator')}: ${shortProjectName(projectName, 40)}`;
}
