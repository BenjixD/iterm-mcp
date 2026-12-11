// Starts agent CLIs in existing panes and restarts them: command line, brief, model, project registration.
// BriefWatcher watches the start.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { callerSessionId, conciseError, contentLines, ControlCharacterSender, detectApprovalPrompt, detectUi, hasAgentReply, RunAppleScript, SessionIO, SessionManager } from '../terminal/index.js';
import { expandHome, readTextFile, sleep, slugify } from '../shared/index.js';
import { type ApprovalMode, findMemberBySessionId, grantedServices, serverServices, type Member, membersOf, type Project, type ProjectSkill, ProjectStore, resolveRoleKind, type ResumeInfo, type RoleKind, workerSessionName, type WorktreeInfo, WORKERS_DONT_ORCHESTRATE } from '../projects/index.js';
import { dropMemberToken, rotateMemberToken } from '../auth/index.js';
import {
  AgentKind, agentKindOf, allowedOpencodeModel, choosesModel, type OpencodeModelRef, opencodeModelRef, paneRunsAgent, resolveAgentCommand, resolveWorkerModel,
} from './agentKind.js';
import BriefWatcher, { type BriefWatchOptions, type LaunchProblem, type StartCheck } from './BriefWatcher.js';
import { renderBrief } from './brief.js';
import { buildCommandLine, type StopHook } from './commandLine.js';
import { type ApprovalPolicy, askingMode, bypassPromptSkipped, matchesItermMcp, claudeApproval, listClaudePermissionModes, opencodePermissions } from './approval.js';
import { agentSessionExists } from './agentSessions.js';
import { createOpencodeSession, deleteOpencodeSession, listOpencodeModels, newOpencodeSessionId, type PermissionRule } from './opencodeApi.js';

/** The brief of an agent in a project that was given none. */
const defaultBrief = (role: string | undefined) =>
  `You are {{label}} on {{projectName}}${role?.trim() ? ': {{role}}' : ''}. Read {{teamFile}} first, then your tasks (task_list). ${WORKERS_DONT_ORCHESTRATE}`;

/** Timeouts and polling of the launcher and its brief watcher; tests make them short. */
export type LaunchTiming = BriefWatchOptions & {
  /** relaunch: how long each Ctrl-C gets to quit the old agent (default 2.5 s). */
  quitWaitMs?: number;
};

export interface LaunchRequest {
  sessionId: string;
  workingDirectory: string;
  /**
   * Starting context for the agent. Written to a brief file. opencode and other
   * commands get it as their initial prompt; Claude Code is told to read the
   * file once its input box is ready.
   */
  brief?: string;
  /**
   * An existing file to use as the brief instead of `brief`, e.g. one brief
   * shared by several agents. Used as is, unless it has {{placeholders}}: then
   * a copy filled in for this pane is written and used instead.
   */
  briefFile?: string;
  /** Short name for the pane / task (e.g. "api-auth"). */
  label?: string;
  /** What this agent is responsible for; listed in the project's team file. */
  role?: string;
  /** Its kind of role, which starts its name ("Developer: ..."). Default: guessed from label and role. */
  roleKind?: RoleKind;
  /** What this agent can do, for its Agent Card; saved on the project member. */
  skills?: ProjectSkill[];
  projectId?: string;
  /** Extra CLI flags, e.g. "--permission-mode acceptEdits". */
  extraArgs?: string;
  /**
   * Model for the agent, e.g. "claude-sonnet-5-5" or, for opencode,
   * "provider/model". Defaults to $ITERM_MCP_WORKER_MODEL, then Claude Sonnet
   * 5.5. "default" leaves it to the agent CLI.
   */
  model?: string;
  /**
   * Agent command to run. Defaults to $ITERM_MCP_AGENT_COMMAND, then to the
   * agent this server runs under (claude or opencode), then to "claude".
   */
  command?: string;
  /** How the agent's permission prompts are handled (the team's approval mode). Applied by the launcher. */
  approval?: ApprovalMode;
  /** Bring a retired member back: `claude --resume` / `opencode --session`, no brief typed. */
  resume?: ResumeInfo;
  /** The worktree the entry's workingDirectory is in, if the server made one; recorded on the member. */
  worktree?: WorktreeInfo;
}

export interface LaunchResult {
  sessionId: string;
  label: string;
  /** What the pane, the opencode session title and Claude's session name are called: also what `claude --resume` takes. */
  sessionName: string;
  workingDirectory: string;
  briefPath?: string;
  /** The opencode session id the agent was started with (--session). */
  agentSessionId?: string;
  /** The Claude conversation id the agent was started with (`--session-id`, or the one resumed), for `claude --resume`. */
  claudeSessionId?: string;
  /** The model the agent was started with, if this launcher chose one. */
  model?: string;
  /** Something that didn't go as asked but didn't stop the launch. */
  warning?: string;
  /** True if the brief had {{placeholders}} that were filled in for this agent. */
  templated?: boolean;
  /** The brief is typed into the agent once its input box is ready, not passed on the command line. */
  briefDelivery?: 'when-ready';
  /** opencode: true once the agent was seen taking its brief. */
  briefSubmitted?: boolean;
  /**
   * The agent started but can't work: its model is unavailable in its
   * directory, or its brief is sitting unsent. launch_agents reports it as
   * not ok, with this reason.
   */
  problem?: LaunchProblem;
  commandLine: string;
  /** The project member the agent was registered as, when launched into a project. */
  member?: Member;
}

interface RelaunchRequest {
  sessionId: string;
  /** Defaults to the project the pane is registered in. */
  projectId?: string;
  model?: string;
  extraArgs?: string;
  command?: string;
  /** Only needed for a pane that isn't registered in a project, or to override. */
  workingDirectory?: string;
  briefFile?: string;
  label?: string;
  role?: string;
  roleKind?: RoleKind;
  /** Only to change the skills. */
  skills?: ProjectSkill[];
}

interface RelaunchResult extends LaunchResult {
  /** An agent was running in the pane and was quit first. */
  quitPrevious: boolean;
  /** The old opencode session, deleted because it never got a reply. */
  removedAgentSessionId?: string;
}


/** What the launcher asks of opencode's service and the OS; replaceable in tests. */
interface OpencodeOps {
  createSession: typeof createOpencodeSession;
  listModels: typeof listOpencodeModels;
  deleteSession: typeof deleteOpencodeSession;
  /** Is an agent process running in the pane? Undefined if it can't tell. */
  agentRunning: typeof paneRunsAgent;
  /** Can the earlier conversation of a retired agent still be resumed? */
  sessionExists: typeof agentSessionExists;
  /** The `--permission-mode` values the installed Claude CLI lists. */
  claudeModes: typeof listClaudePermissionModes;
  /** Is Claude's Bypass Permissions confirmation switched off in the user's settings? */
  bypassSkipped: typeof bypassPromptSkipped;
}

/** One launch_agents entry's outcome: started, or why not. `launched` marks an agent that did start but can't work. */
export type LaunchOutcome =
  | { ok: true; result: LaunchResult }
  | { ok: false; sessionId: string; label?: string; error: string; state?: string; launched?: true };

/** The Stop hook for a worker: given the state home, the project id and the label. */
type StopHookFor = (home: string, projectId: string, label: string) => StopHook | undefined;

export default class AgentLauncher {
  private store: ProjectStore;
  private io: SessionIO;
  private panes: SessionManager;
  private controlCharacters: ControlCharacterSender;
  private timing: LaunchTiming;
  private watcher: BriefWatcher;
  private opencode: OpencodeOps;
  /** The Stop hook a Claude worker of a project is started with, so reminders reach the model as its turn ends instead of being typed. None: no hook. */
  private stopHookFor?: StopHookFor;
  /** Brief deliveries of the Claude agents started by this launcher, by pane (kept once done); callers and tests can wait for them. */
  readonly deliveries = new Map<string, Promise<boolean>>();

  /** The pending brief delivery of a Claude agent started by this launcher: true once typed. */
  briefDelivery(sessionId: string): Promise<boolean> | undefined {
    return this.deliveries.get(sessionId);
  }

  constructor(
    store: ProjectStore = new ProjectStore(),
    runner?: RunAppleScript,
    timing: LaunchTiming = {},
    opencode: Partial<OpencodeOps> = {},
    stopHookFor?: StopHookFor,
  ) {
    this.stopHookFor = stopHookFor;
    this.store = store;
    this.io = new SessionIO(runner);
    this.panes = new SessionManager(runner);
    this.controlCharacters = new ControlCharacterSender(runner);
    this.timing = timing;
    this.watcher = new BriefWatcher(this.io, timing);
    this.opencode = { createSession: createOpencodeSession, listModels: listOpencodeModels, deleteSession: deleteOpencodeSession, agentRunning: paneRunsAgent, sessionExists: agentSessionExists, claudeModes: listClaudePermissionModes, bypassSkipped: bypassPromptSkipped, ...opencode };
  }

  private labelFor(options: LaunchRequest, workingDirectory?: string): string {
    const dir = workingDirectory ?? resolve(expandHome(options.workingDirectory || '.'));
    return options.label?.trim() || slugify(dir.split('/').pop() || 'agent');
  }

  /**
   * Launches several agents concurrently. Each entry succeeds or fails on its
   * own. Duplicate sessions or labels (within a project) in one batch are
   * rejected up front, since they would race on the same pane or brief file.
   */
  async launchMany(list: LaunchRequest[]): Promise<LaunchOutcome[]> {
    if (!Array.isArray(list) || list.length === 0) throw new Error('agents must be a non-empty array');

    const sessionCount = new Map<string, number>();
    const labelCount = new Map<string, number>();
    const labelKey = (o: LaunchRequest) => `${o.projectId ?? ''}\u0000${slugify(this.labelFor(o))}`;
    for (const o of list) {
      sessionCount.set(o.sessionId, (sessionCount.get(o.sessionId) ?? 0) + 1);
      labelCount.set(labelKey(o), (labelCount.get(labelKey(o)) ?? 0) + 1);
    }

    // Agents in the same directory share one `opencode models` run.
    const modelsByDirectory = new Map<string, Promise<string[]>>();
    const listModels = (directory: string) => {
      if (!modelsByDirectory.has(directory)) modelsByDirectory.set(directory, this.opencode.listModels(directory));
      return modelsByDirectory.get(directory)!;
    };

    return Promise.all(list.map(async o => {
      const label = this.labelFor(o);
      if ((sessionCount.get(o.sessionId) ?? 0) > 1) {
        return { ok: false as const, sessionId: o.sessionId, label, error: 'The same sessionId appears more than once in this batch' };
      }
      if ((labelCount.get(labelKey(o)) ?? 0) > 1) {
        return { ok: false as const, sessionId: o.sessionId, label, error: `The label "${label}" appears more than once in this batch for the same project` };
      }
      try {
        const result = await this.launch(o, listModels);
        // Started, but it can't work: not a success.
        if (result.problem) return { ok: false as const, sessionId: o.sessionId, label: result.label, state: result.problem.state, launched: true as const, error: result.problem.reason };
        return { ok: true as const, result };
      } catch (error) {
        return { ok: false as const, sessionId: o.sessionId, label, error: conciseError(error) };
      }
    }));
  }

  /**
   * Quits the agent running in a pane (Ctrl-C until its UI is gone) and waits
   * for the shell. Resolves true once no agent UI shows.
   */
  private async quitAgent(sessionId: string, opts: { waitMs?: number; pollMs?: number } = {}): Promise<boolean> {
    const attempts = 4;
    const waitMs = opts.waitMs ?? 2_500;
    const pollMs = opts.pollMs ?? 250;
    for (let i = 0; i <= attempts; i++) {
      const start = Date.now();
      do {
        // Claude Code leaves its last screen behind when it quits, so ask the
        // OS first and go by the screen only if that can't tell.
        const running = await this.opencode.agentRunning(sessionId).catch(() => undefined);
        if (running === false) return true;
        if (running === undefined) {
          const screen = await this.io.readContents(sessionId);
          if (!detectUi(screen) && !detectApprovalPrompt(screen)) return true;
        }
        if (i === 0) break; // nothing sent yet
        await sleep(pollMs);
      } while (Date.now() - start < waitMs);
      if (i === attempts) break;
      await this.controlCharacters.send('C', sessionId);
    }
    return false;
  }

  /**
   * Restarts the agent in a pane with the same label, role, brief, working
   * directory and project, optionally on another model or with other flags.
   * The old agent is quit first. An opencode session that never got a reply
   * (a failed start) is deleted, so it doesn't linger as a tab.
   */
  async relaunch(options: RelaunchRequest): Promise<RelaunchResult> {
    if (!options.sessionId) throw new Error('sessionId is required');
    const project = options.projectId ? this.store.requireProject(options.projectId) : this.store.findMembership(options.sessionId)?.project;
    const entry = project && findMemberBySessionId(project, options.sessionId);
    if (options.projectId && !entry) throw new Error(`Session ${options.sessionId} is not in project ${options.projectId}.`);
    const workingDirectory = options.workingDirectory ?? entry?.workingDirectory;
    if (!workingDirectory) throw new Error(`Session ${options.sessionId} is not registered in a project, so pass workingDirectory (and promptFile, label, role) to relaunch it.`);

    const before = await this.io.readContents(options.sessionId);
    const ui = detectUi(before);
    const neverReplied = ui ? !hasAgentReply(contentLines(before, ui), ui) : false;
    const running = await this.opencode.agentRunning(options.sessionId).catch(() => undefined);
    if (running ?? Boolean(ui || detectApprovalPrompt(before))) {
      if (!(await this.quitAgent(options.sessionId, { waitMs: this.timing.quitWaitMs, pollMs: this.timing.pollMs }))) {
        throw new Error(`Could not quit the agent in ${options.sessionId}: it still shows its UI after several Ctrl-C. Read the pane.`);
      }
    }

    const oldAgentSessionId = this.store.agentSessionIdOf(options.sessionId);
    let removedOldSession = false;
    if (oldAgentSessionId && neverReplied) {
      try {
        await this.opencode.deleteSession(oldAgentSessionId);
        removedOldSession = true;
      } catch {
        // Cosmetic: a leftover tab.
      }
    }

    const briefFile = options.briefFile ?? entry?.briefPath;
    const result = await this.launch({
      sessionId: options.sessionId,
      workingDirectory,
      ...(briefFile ? { briefFile } : {}),
      label: options.label ?? entry?.label,
      role: options.role ?? entry?.role,
      roleKind: options.roleKind ?? entry?.roleKind,
      skills: options.skills ?? entry?.skills,
      projectId: project?.id,
      extraArgs: options.extraArgs,
      model: options.model ?? entry?.model,
      command: options.command ?? entry?.command,
      ...(entry?.approval ? { approval: entry.approval } : {}),
      ...(entry?.worktree ? { worktree: entry.worktree } : {}),
    });
    if (project && entry && entry.label !== result.label) dropMemberToken(project.id, entry.label, this.store.home);
    return { ...result, quitPrevious: Boolean(running ?? ui), ...(removedOldSession ? { removedAgentSessionId: oldAgentSessionId } : {}) };
  }

  /**
   * The brief file for an agent: `briefFile` as is, unless it has
   * {{placeholders}}, or `brief` written to a file. Without either, an agent
   * of a project (a known agent CLI) gets `defaultBrief`: left without one it
   * sits at an empty input box, and a task is only a pointer the monitor
   * types once the pane is idle, which a pane that never replied is not. None
   * for anything else.
   */
  private prepareBrief(options: LaunchRequest, label: string, project: Project | undefined, workingDirectory: string, kind: AgentKind | undefined): { briefPath?: string; templated: boolean } {
    const brief = options.brief?.trim() || options.briefFile || !project || !kind ? options.brief : defaultBrief(options.role);
    const hasBrief = Boolean(brief?.trim());
    if (hasBrief && options.briefFile) throw new Error('Pass prompt or promptFile, not both');

    let briefPath: string | undefined;
    let template: string | undefined;
    if (options.briefFile) {
      const sharedPath = resolve(expandHome(options.briefFile));
      template = readTextFile(options.briefFile, 'promptFile');
      briefPath = sharedPath; // used as is, unless it has placeholders
    } else if (hasBrief) {
      template = brief!;
    }

    let templated = false;
    if (template !== undefined) {
      const rendered = renderBrief(template, {
        label,
        role: options.role?.trim() ?? '',
        sessionId: options.sessionId,
        projectId: project?.id ?? '',
        teamFile: project ? this.store.teamFilePath(project.id) : '',
        projectName: project?.name ?? '',
        workingDirectory,
      });
      templated = rendered !== null;
      if (rendered !== null || !options.briefFile) {
        const dir = project
          ? join(this.store.projectDir(project.id), 'briefs')
          : join(this.store.home, 'briefs');
        mkdirSync(dir, { recursive: true });
        // One file per pane. Naming by label alone let two launches with the
        // same (or the same default) label overwrite each other's brief before
        // the shell read it, so an agent could start with another's brief.
        briefPath = join(dir, `${slugify(label)}--${slugify(options.sessionId).slice(0, 12)}.md`);
        const text = rendered ?? template;
        writeFileSync(briefPath, text.endsWith('\n') ? text : text + '\n');
      }
    }

    return { briefPath, templated };
  }

  /** Checks the launch request (pane, directory) and returns the resolved working directory. */
  private checkTarget(options: LaunchRequest): string {
    if (!options.sessionId) throw new Error('sessionId is required');
    if (!options.workingDirectory) throw new Error('workingDirectory is required');
    if (options.sessionId === callerSessionId()) {
      throw new Error('Refusing to launch an agent in the session this MCP server is running in (your own pane). Pick another pane.');
    }
    const workingDirectory = resolve(expandHome(options.workingDirectory));
    if (!existsSync(workingDirectory) || !statSync(workingDirectory).isDirectory()) {
      throw new Error(`workingDirectory does not exist or is not a directory: ${workingDirectory}`);
    }
    return workingDirectory;
  }

  /** A retired agent comes back only on the CLI it ran on, and only if its conversation still exists. */
  private async checkResumable(resume: ResumeInfo, kind: AgentKind | undefined): Promise<void> {
    if (kind !== resume.agent) throw new Error(`The member was last run on ${resume.agent}, so it cannot be resumed with ${kind ?? 'another command'}. Launch it fresh with the summary as context.`);
    if (!(await this.opencode.sessionExists(kind, resume.sessionId))) {
      throw new Error(`The ${kind} conversation ${resume.sessionId} is gone, so the member cannot be resumed. Launch a fresh one with the retire summary${resume.summary ? ` ("${resume.summary}")` : ''} as context.`);
    }
  }

  /** Briefs are named after the label, so labels must be unique in a project. */
  private checkLabelIsFree(project: Project, label: string, sessionId: string): void {
    const clash = membersOf(project).find(m => slugify(m.label) === slugify(label) && m.sessionId !== sessionId);
    if (clash) throw new Error(`Label "${label}" is already used in project ${project.id} by session ${clash.sessionId}. Pick another label.`);
  }

  /** Adds the launched agent to its project as a worker and gives it a fresh token. */
  private registerWorker(
    project: Project, options: LaunchRequest, label: string, roleKind: RoleKind | undefined, workingDirectory: string, briefPath: string | undefined,
    applied: { agentSessionId?: string; claudeSessionId?: string; model?: string; command?: string; approval?: ApprovalMode },
  ): Member {
    const member = this.store.addMember(project.id, {
      sessionId: options.sessionId,
      label,
      kind: 'agent',
      workingDirectory,
      briefPath,
      role: options.role?.trim() || undefined,
      roleKind,
      skills: options.skills,
      ...applied,
      ...(options.worktree ? { worktree: options.worktree } : {}),
    });
    rotateMemberToken(project.id, label, this.store.home);
    return member;
  }

  /**
   * The model a new agent starts on, with a warning if it was replaced or
   * could not be set. For opencode the model (and the approval rules) are
   * created into the agent's session first, and a model its directory does
   * not allow fails the launch before anything is started. The session is
   * created with its name as title. A session that has to carry approval rules
   * or a model other than the default is never started without them: if it
   * cannot be created, the launch fails instead of running on opencode's own
   * default model with no rules.
   */
  private async chooseModel(
    options: LaunchRequest, kind: AgentKind | undefined, agentSessionId: string | undefined, workingDirectory: string, listModels: OpencodeOps['listModels'], sessionName: string,
    permissions?: PermissionRule[],
  ): Promise<{ model?: string; warning?: string }> {
    // Only known agent CLIs get a model, and not if extraArgs already sets one.
    let model = kind && !choosesModel(options.extraArgs) ? resolveWorkerModel(options.model) : undefined;
    if (kind !== 'opencode') return { model };
    if (!model) {
      await this.createNamedSession(agentSessionId!, workingDirectory, undefined, sessionName, permissions);
      return {};
    }

    let available: string[] = [];
    try {
      available = await listModels(workingDirectory);
    } catch {
      // Can't tell; let opencode decide.
    }
    let warning: string | undefined;
    if (available.length) ({ model, warning } = allowedOpencodeModel(model, available, workingDirectory));
    const strict = Boolean(permissions?.length) || model !== resolveWorkerModel(undefined);
    try {
      await this.opencode.createSession(agentSessionId!, workingDirectory, opencodeModelRef(model), sessionName, permissions);
    } catch (error) {
      const reason = (error as Error).message.split('\n')[0];
      if (strict) throw new Error(`Could not start the opencode session on ${model}${permissions?.length ? ' with the approval rules' : ''} (${reason}); not starting the agent, which would run on opencode's default model${permissions?.length ? ' and ask nothing' : ''}.`);
      warning = `${warning ? warning + ' ' : ''}Could not set the model to ${model} (${reason}), so the agent uses opencode's default model.`;
      await this.createNamedSession(agentSessionId!, workingDirectory, undefined, sessionName);
      return { warning };
    }
    return { model, warning };
  }

  /** Creates the agent's opencode session on opencode's default model, only to give it its name; opencode then makes the session itself, with an automatic title. */
  private async createNamedSession(agentSessionId: string, directory: string, model: OpencodeModelRef | undefined, title: string, permissions?: PermissionRule[]): Promise<void> {
    try {
      await this.opencode.createSession(agentSessionId, directory, model, title, permissions);
    } catch (error) {
      if (permissions?.length) throw new Error(`Could not create the opencode session with the approval rules (${(error as Error).message.split('\n')[0]}); not starting the agent.`);
      // Cosmetic: the agent still starts.
    }
  }

  /**
   * opencode takes its brief on the command line and Claude has it typed in
   * (`delivery`); watches the pane to see that the brief went in.
   */
  private async checkBriefWentIn(
    sessionId: string, kind: AgentKind | undefined, briefPath: string | undefined, delivery: Promise<boolean> | undefined,
  ): Promise<{ briefSubmitted?: boolean; problem?: LaunchProblem; note?: string }> {
    let check: StartCheck;
    let nextStep = '';
    if (delivery) {
      check = await this.watcher.checkClaudeStart(sessionId, delivery);
    } else if (kind === 'opencode' && briefPath) {
      check = await this.watcher.checkOpencodeStart(sessionId);
      nextStep = ' Check the pane.';
    } else {
      return {};
    }
    if (check.submitted) return { briefSubmitted: true };
    return { briefSubmitted: false, problem: check.problem, note: !check.problem && check.note ? check.note + nextStep : undefined };
  }

  /**
   * What the worker may do without asking: the team's approval mode (the entry's, else the charter's) and, in a project
   * with a charter, its rules for posting outside the team. Undefined for a worker outside any team mode.
   */
  private policyFor(options: LaunchRequest, project: Project | undefined, roleKind: RoleKind | undefined): ApprovalPolicy | undefined {
    const charter = project?.charter;
    const mode = options.approval ?? charter?.approval;
    if (!mode || !project) return undefined;
    const communicator = roleKind === 'communicator';
    const externalTools = (charter?.externalTools ?? []).filter(name => !matchesItermMcp(name));
    // `auto` holds only for services the user granted a destination for; the rest ask each time.
    const granted = charter?.external === 'auto' ? grantedServices(charter.destinations) : [];
    const autoTools = externalTools.filter(tool => serverServices(tool).some(service => granted.includes(service)));
    const draftsDir = communicator ? join(this.store.projectDir(project.id), 'drafts') : undefined;
    if (draftsDir) mkdirSync(draftsDir, { recursive: true });
    const allowDirs = [this.store.projectDir(project.id)];
    if (options.worktree) allowDirs.push(options.worktree.path, join(options.worktree.repo, '.git'));
    return {
      mode,
      allowDirs,
      ...(charter ? { external: { communicator, autoTools, autoGithub: granted.includes('github'), tools: externalTools, read: charter.externalRead, ...(draftsDir ? { draftsDir } : {}) } } : {}),
    };
  }

  /**
   * Starts an agent (Claude Code by default) in an existing iTerm session, with
   * an optional starting brief, and optionally registers it in a project.
   * `resume` brings back a retired agent with its conversation: no brief is typed.
   */
  async launch(options: LaunchRequest, listModels: OpencodeOps['listModels'] = this.opencode.listModels): Promise<LaunchResult> {
    const workingDirectory = this.checkTarget(options);

    const project = options.projectId ? this.store.requireProject(options.projectId) : undefined;
    const label = this.labelFor(options, workingDirectory);
    if (project) this.checkLabelIsFree(project, label, options.sessionId);
    const command = resolveAgentCommand(options.command ?? options.resume?.agent);
    const kind = agentKindOf(command);

    const resume = options.resume;
    if (resume) await this.checkResumable(resume, kind);
    const { briefPath, templated } = resume ? { briefPath: undefined, templated: false } : this.prepareBrief(options, label, project, workingDirectory, kind);

    const roleKind = resolveRoleKind(options.roleKind, label, options.role);
    const sessionName = workerSessionName({ kind: roleKind, label, projectName: project?.name });
    // For claude the brief is typed once the session is ready (see BriefWatcher.deliverBrief);
    // other commands, opencode included, get it on the command line.
    const deferBrief = Boolean(briefPath) && kind === 'claude';
    const policy = kind ? this.policyFor(options, project, roleKind) : undefined;
    const agentSessionId = kind === 'opencode' ? resume?.sessionId ?? newOpencodeSessionId() : undefined;
    const claudeSessionId = kind === 'claude' ? resume?.sessionId ?? randomUUID() : undefined;

    const chosen = resume
      ? { model: options.model && !choosesModel(options.extraArgs) ? resolveWorkerModel(options.model) : undefined }
      : await this.chooseModel(options, kind, agentSessionId, workingDirectory, listModels, sessionName, kind === 'opencode' && policy ? opencodePermissions(policy) : undefined);
    const model = chosen.model;
    const asking = kind === 'claude' && policy ? askingMode(await this.opencode.claudeModes()) : undefined;
    const approval = kind === 'claude' && policy ? claudeApproval(policy, asking) : undefined;
    const approvalWarnings: string[] = [];
    if (approval && policy && !asking && policy.mode === 'everywhere') approvalWarnings.push(`Could not tell which permission mode asks, so this worker runs in your Claude default mode.`);
    if (approval?.permissionMode === 'bypassPermissions' && !this.opencode.bypassSkipped()) approvalWarnings.push(`Claude shows a one-time Bypass Permissions confirmation in this pane: someone has to accept it (or set skipDangerousModePermissionPrompt in ~/.claude/settings.json).`);

    const commandLine = buildCommandLine({
      workingDirectory, command, extraArgs: options.extraArgs, briefPath: deferBrief ? undefined : briefPath, paneTitle: sessionName,
      addDir: project ? this.store.projectDir(project.id) : undefined, agentSessionId, model, approval,
      ...(resume ? { resumeId: resume.sessionId } : { claudeSessionId }),
      stopHook: project && kind === 'claude' ? this.stopHookFor?.(this.store.home, project.id, label) : undefined,
    });

    // Recorded before the agent starts, so its first call is already traceable.
    if (agentSessionId) {
      this.store.recordAgent({ agentSessionId, sessionId: options.sessionId, label, projectId: project?.id });
    }

    // No waiting after typing: the agent is interactive.
    await this.panes.renamePane(options.sessionId, sessionName);
    await this.io.typeLine(options.sessionId, commandLine);

    const member = project && this.registerWorker(project, options, label, roleKind, workingDirectory, briefPath, {
      agentSessionId, claudeSessionId, model, ...(kind ? { command } : {}), ...(policy ? { approval: policy.mode } : {}),
    });

    let delivery: Promise<boolean> | undefined;
    if (deferBrief) {
      delivery = this.watcher.deliverBrief(options.sessionId, briefPath!).catch(() => false);
      this.deliveries.set(options.sessionId, delivery);
    }

    const started = await this.checkBriefWentIn(options.sessionId, kind, briefPath, delivery);
    const warning = [chosen.warning, ...approvalWarnings, started.note].filter(Boolean).join(' ');

    return {
      sessionId: options.sessionId,
      label,
      sessionName,
      workingDirectory,
      briefPath,
      ...(agentSessionId ? { agentSessionId } : {}),
      ...(claudeSessionId ? { claudeSessionId } : {}),
      ...(model ? { model } : {}),
      ...(warning ? { warning } : {}),
      ...(deferBrief ? { briefDelivery: 'when-ready' as const } : {}),
      ...(started.briefSubmitted !== undefined ? { briefSubmitted: started.briefSubmitted } : {}),
      ...(started.problem ? { problem: started.problem } : {}),
      ...(templated ? { templated } : {}),
      commandLine,
      member,
    };
  }
}
