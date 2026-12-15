// Shapes what tools return to the model: pane rows and pane text.

/** A list_sessions row: `isCurrent` only when true. */
export function paneRow<T extends { isCurrent?: boolean }>(pane: T): Omit<T, 'isCurrent'> & { isCurrent?: true } {
  const { isCurrent, ...rest } = pane;
  return isCurrent ? { ...rest, isCurrent: true } : rest;
}

/**
 * What read_terminal_output returns for a pane's text. A pane with nothing in
 * it would be empty text, which some clients (Code Mode) hand to the model as null.
 */
export function paneTextReply(text: string): string {
  return text.trim() ? text : '[iterm-mcp: the pane has no text to show: it is blank.]';
}
