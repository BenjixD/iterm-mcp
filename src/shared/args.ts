/** Arguments of a task_* call, before they are checked. */
export type Args = Record<string, unknown>;

/** A string argument. Missing or blank: undefined, or an error if `required`. */
export function str(value: unknown, name: string, { required = false }: { required?: boolean } = {}): string | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (required) throw new Error(`${name} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value;
}
