// How many Chromiums this process may have open at once (TM-1553).
//
// A hosted Studio limits visitor *jobs*, but one customer visit can open a browser per customer,
// so the job limit alone let three paid visits start thirty headless Chromiums on one server with
// no memory cap. Every launch goes through launchWebBrowser, so the limit lives there: a launch
// takes a slot first and gives it back when the browser disconnects (closed, crashed or killed)
// or the launch fails. TAPP_MAX_BROWSERS unset means no limit — a person's own machine is theirs
// to fill; the hosted Studio sets it.
//
// A launch over the limit waits rather than fails, because a customer visit asking for ten
// customers on six slots should finish, just not all at once. It stops waiting after a while, so
// a job that somehow needs more browsers at once than exist cannot hang forever.

const WAIT_LIMIT_MS = 10 * 60 * 1000;

let open = 0;
const waiting = [];

export function browserLimit(environment = process.env) {
  const limit = Number.parseInt(String(environment.TAPP_MAX_BROWSERS || ""), 10);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : Infinity;
}

/** What the limit looks like right now, for a progress line. */
export function browserSlots(environment = process.env) {
  const limit = browserLimit(environment);
  return { limit, open, free: Math.max(0, limit - open), waiting: waiting.length };
}

/**
 * Take a slot, waiting if none is free. Resolves to a release function that is safe to call more
 * than once (a failed launch and a later disconnect may both call it).
 */
export async function acquireBrowserSlot(environment = process.env, { onWait = () => {}, waitLimitMs = WAIT_LIMIT_MS } = {}) {
  const limit = browserLimit(environment);
  if (open >= limit) {
    onWait({ limit, open, waiting: waiting.length + 1 });
    await new Promise((resolve, reject) => {
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        reject(new Error("This server is running as many browsers as it can; try again in a few minutes."));
      }, waitLimitMs);
      waiting.push(entry);
    });
    // The releaser handed this slot over without decrementing, so `open` already counts it.
  } else {
    open += 1;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waiting.shift();
    if (next) { clearTimeout(next.timer); next.resolve(); } else open -= 1;
  };
}
