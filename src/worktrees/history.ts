// projects/<id>/HISTORY.md: what a fresh orchestrator reads, with TEAM.md, to take over. The server only appends dated lines.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const HEADER = (name: string) => `# ${name} — history\n\n## Now\n\n_Nothing recorded yet._\n\n## Log\n\n`;

const historyPath = (projectDir: string): string => join(projectDir, 'HISTORY.md');

/** Adds `- <date time> <text>` to the Log of the history, creating the file (with an empty Now block) if there is none. */
export function appendHistory(projectDir: string, projectName: string, text: string, at: Date = new Date()): void {
  const file = historyPath(projectDir);
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) {
    try {
      writeFileSync(file, HEADER(projectName), { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const two = (n: number) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
  appendFileSync(file, `- ${stamp} ${text.replace(/\s*\n\s*/g, ' ')}\n`);
}
