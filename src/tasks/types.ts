import type { Project } from '../projects/types.js';

/** The member making a call, in `project`: ORCHESTRATOR_LABEL or a member label. Found from the calling pane or token, never from arguments. */
export interface Caller {
  project: Project;
  label: string;
}
