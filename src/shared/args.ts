// Reading tool arguments: strict (str) and lenient (optionalString) string parsing, and number clamping.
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

/** Like str, but any non-blank value is accepted and turned into a string. For handlers, which are lenient about argument types. */
export const optionalString = (value: unknown): string | undefined =>
  value === undefined || value === null || String(value).trim() === '' ? undefined : String(value);

/** A number argument limited to [min, max]; `fallback` when it is missing or not a number. */
export const clamp = (value: unknown, fallback: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Number(value) || fallback));
