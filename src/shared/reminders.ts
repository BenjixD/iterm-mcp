/**
 * Whether reminders about tasks may reach an agent without being typed into its
 * pane (a Stop hook for Claude, a hidden message for opencode). Off with
 * ITERM_MCP_HIDDEN_REMINDERS=0, which makes every reminder a typed line.
 * Read once by whoever starts the agents or the monitor, then passed down.
 */
export function hiddenRemindersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ITERM_MCP_HIDDEN_REMINDERS !== '0';
}
