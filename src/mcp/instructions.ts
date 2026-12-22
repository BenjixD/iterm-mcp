/**
 * Server instructions, sent in the initialize result. Clients put them in the
 * system prompt, so every session pays for them: keep it short.
 */
export const SERVER_INSTRUCTIONS = `iterm-mcp drives iTerm panes: shell commands, dev servers, logs. Never type into your own pane (isSelf in list_sessions). Agent workers, teams and tasks are not here: they go through A-team (\`ateam team start\`).`;
