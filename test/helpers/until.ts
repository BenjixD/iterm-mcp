/** Polls `check` every 10 ms until it returns something truthy, which it returns; throws after `ms`. */
export const until = async <T>(check: () => T | Promise<T>, ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for a condition');
    await new Promise(r => setTimeout(r, 10));
  }
};
