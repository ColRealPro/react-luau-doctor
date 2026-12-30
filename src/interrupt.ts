const YIELD_MS = 50;

let yieldedAt = 0;

/** A scan on one thread never goes idle, so a Ctrl+C handler couldn't run until the end without this */
export async function letInterruptThrough(): Promise<void> {
  if (process.listenerCount("SIGINT") === 0 || performance.now() - yieldedAt < YIELD_MS) return;
  await new Promise<void>((resolve) => setImmediate(resolve));
  yieldedAt = performance.now();
}
