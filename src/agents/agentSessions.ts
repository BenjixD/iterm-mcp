// Does an agent's earlier conversation still exist, so it can be resumed?
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getOpencodeSession } from './opencodeApi.js';
import type { AgentKind } from './agentKind.js';

/** Claude keeps a conversation as `<config dir>/projects/<project>/<id>.jsonl`. */
function claudeSessionExists(id: string, configDir: string = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')): boolean {
  const projects = join(configDir, 'projects');
  try {
    return readdirSync(projects).some(project => existsSync(join(projects, project, `${id}.jsonl`)));
  } catch {
    return false;
  }
}

/** True if the conversation can be resumed; false if it is gone. */
export async function agentSessionExists(kind: AgentKind, id: string): Promise<boolean> {
  if (kind === 'claude') return claudeSessionExists(id);
  try {
    await getOpencodeSession(id);
    return true;
  } catch {
    return false;
  }
}
