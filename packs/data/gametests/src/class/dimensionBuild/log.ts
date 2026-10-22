/**
 * Logs an error with a label so a failing callback can be located.
 * Never reads `.stack` (reading it threw InvalidArgumentError in some runtimes) and
 * every access is guarded, so this function can never throw.
 */
let prefix = "[Dimension]";
/** Sets the prefix of every logged line (the dimension script passes its dimension's name). */
export function setLogPrefix(name: string): void { prefix = "[" + String(name) + "]"; }

export function logError(label: string, err: unknown): void {
  let text = prefix + " log failed";
  try {
    let message = "";
    if (typeof err === "string") {
      message = err;
    } else if (err !== null && typeof err === "object") {
      let name = "";
      let msg = "";
      try { name = String((err as { name?: unknown }).name ?? ""); } catch {}
      try { msg = String((err as { message?: unknown }).message ?? ""); } catch {}
      message = (name ? name + ": " : "") + msg;
    } else {
      message = String(err);
    }
    text = prefix + " " + String(label) + ": " + message;
  } catch {}

  try {
    const c = (globalThis as unknown as { console?: { warn?: (m: string) => void } }).console;
    if (c && typeof c.warn === "function") c.warn(String(text));
  } catch {}
}
