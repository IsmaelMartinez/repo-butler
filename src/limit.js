// A zero-dependency concurrency limiter for GitHub client calls.
//
// fetchPortfolioDetails fans out ~20 reads per repo, all at once, across every
// repo: one pass over four repos was measured at 84 requests in flight. That is
// fine for the scheduled pipeline (Infinity, the default, so its behaviour is
// unchanged) but not for an on-demand caller that wants to stay clear of
// GitHub's secondary rate limits (the private view, ADR-018).

/**
 * @param {number} max positive integer, or Infinity for no limit
 * @returns {<T>(fn: () => Promise<T>) => Promise<T>}
 */
export function createLimiter(max) {
  if (max === Infinity) return fn => fn();
  if (!Number.isInteger(max) || max < 1) {
    throw new TypeError(`concurrency must be a positive integer or Infinity, got ${String(max)}`);
  }
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => { active--; next(); });
  };
  return fn => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

/**
 * Wrap every method of a client so each call holds one limiter slot for its
 * whole duration. The client's methods call each other through their closure,
 * not through this wrapper (paginate's pages, prCiGreen's two reads), so a
 * slot is never awaited while another is held: no nested acquisition, no
 * deadlock, and one call's internal requests are sequential anyway. The
 * original client is left untouched.
 *
 * @template {object} C
 * @param {C} gh
 * @param {number} max
 * @returns {C}
 */
export function limitClient(gh, max) {
  const limit = createLimiter(max);
  if (max === Infinity) return gh;
  const wrapped = {};
  for (const [key, value] of Object.entries(gh)) {
    wrapped[key] = typeof value === 'function' ? (...args) => limit(() => value(...args)) : value;
  }
  return wrapped;
}
