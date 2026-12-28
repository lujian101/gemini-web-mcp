import { normalizePathKey } from "../approval/store.js";

// Module-level on purpose: the HTTP handler builds a fresh McpServer for every request, so a
// queue kept inside that instance could never order two requests against each other.
const tails = new Map<string, Promise<void>>();

/**
 * Run `task` once every earlier operation on the same file has settled. A request aborted
 * while it is still waiting is released at once and never reaches `task`; after `task` has
 * started, aborting is `task`'s own responsibility.
 */
export function runExclusiveToFile<T>(
  file: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T>
): Promise<T> {
  const key = normalizePathKey(file);
  const previous = tails.get(key) ?? Promise.resolve();
  let started = false;
  const turn = previous.then(() => {
    started = true;
    signal?.throwIfAborted();
    return task();
  });
  // The tail never rejects, so a failed operation cannot poison the ones queued behind it.
  const tail: Promise<void> = turn.then(
    () => undefined,
    () => undefined
  );
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });

  if (!signal) return turn;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (!started) reject(signal.reason);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    turn.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}
