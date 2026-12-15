// Reading tool arguments: lenient string parsing and number clamping.

/** Any non-blank value, turned into a string; missing or blank: undefined. Handlers are lenient about argument types. */
export const optionalString = (value: unknown): string | undefined =>
  value === undefined || value === null || String(value).trim() === '' ? undefined : String(value);

/** A number argument limited to [min, max]; `fallback` when it is missing or not a number. */
export const clamp = (value: unknown, fallback: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Number(value) || fallback));
