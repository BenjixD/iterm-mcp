import { execFile } from 'node:child_process';

/**
 * Credentials we hold for remote A2A agents (docs/a2a-phase2.md, section 3)
 * live in the macOS Keychain, not in projects.json: one generic password per
 * credential, service "iterm-mcp-a2a", account = the credential ref stored
 * with the member. The secret is never logged, returned by a tool or put in
 * an error message.
 */

export const KEYCHAIN_SERVICE = 'iterm-mcp-a2a';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `security` with these arguments. Tests inject a fake. */
export type SecurityRunner = (args: string[]) => Promise<RunResult>;

export const runSecurity: SecurityRunner = args =>
  new Promise(resolve => {
    execFile('security', args, { encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException).code === 'number' ? (error as unknown as { code: number }).code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });

/** security exits with 44 when the item does not exist. */
const NOT_FOUND = 44;

export interface Keychain {
  /** Stores or replaces the credential. */
  store(ref: string, secret: string): Promise<void>;
  /** The credential, or undefined if there is none. */
  read(ref: string): Promise<string | undefined>;
  /** Removes it. Returns false if there was none. */
  delete(ref: string): Promise<boolean>;
}

/** Keeps stderr text, which may echo arguments, out of errors. */
function failure(what: string, ref: string, result: RunResult): Error {
  return new Error(`Keychain: could not ${what} the credential ${JSON.stringify(ref)} (security exited with ${result.code}).`);
}

export function createKeychain(run: SecurityRunner = runSecurity): Keychain {
  return {
    async store(ref, secret) {
      if (!ref) throw new Error('Keychain: a credential ref is required');
      if (!secret) throw new Error('Keychain: the credential is empty');
      const r = await run(['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', ref, '-w', secret]);
      if (r.code !== 0) throw failure('store', ref, r);
    },
    async read(ref) {
      const r = await run(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', ref, '-w']);
      if (r.code === NOT_FOUND) return undefined;
      if (r.code !== 0) throw failure('read', ref, r);
      return r.stdout.replace(/\r?\n$/, '');
    },
    async delete(ref) {
      const r = await run(['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', ref]);
      if (r.code === NOT_FOUND) return false;
      if (r.code !== 0) throw failure('delete', ref, r);
      return true;
    },
  };
}

/** The ref of a member's credential: stable, one per project and label. */
export function credentialRefFor(projectId: string, label: string): string {
  return `${projectId}/${label}`;
}
