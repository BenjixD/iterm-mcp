// The approved team of a project (its charter) and the state of its members.
import { type CharterMemberState, ProjectStore } from '../projects/index.js';

/**
 * Records that a charter member is `active` (launched or added), `retired`
 * (removed or closed) or `planned`. Does nothing for a project without a charter
 * or a label the charter does not list.
 */
export function markCharterMember(projectId: string, label: string, state: CharterMemberState, store: ProjectStore = new ProjectStore()): void {
  store.updateCharter(projectId, charter => {
    const member = charter.members.find(m => m.id === label);
    if (member) member.state = state;
  });
}
