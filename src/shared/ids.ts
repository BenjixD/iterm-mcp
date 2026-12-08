// Names and ids shared by several layers: label slugs and the orchestrator's member label.
/** The member label of a project's orchestrator. */
export const ORCHESTRATOR_LABEL = 'orchestrator';

export function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'item';
}
