type Slot = { running: Promise<unknown>; next: Promise<unknown> | null };

const KEY = "__mtsSingleFlight";

function slots(): Map<string, Slot> {
  // On globalThis because a release can hold more than one instance of a module.
  const g = globalThis as typeof globalThis & { [KEY]?: Map<string, Slot> };
  return (g[KEY] ??= new Map());
}

/**
 * Wrap `work` so two calls never overlap in this process. A call that arrives
 * during a run does not join it — that run may already have read its input — but
 * shares one follow-up run with everyone else who is waiting.
 *
 * The portal runs as a single Node process. Running more than one needs a lock
 * in the database instead.
 */
export function singleFlight<A extends unknown[], T>(name: string, work: (...args: A) => Promise<T>) {
  const begin = (args: A): Promise<T> => {
    const slot: Slot = { running: Promise.resolve(), next: null };
    const run = (async () => {
      try {
        return await work(...args);
      } finally {
        if (slots().get(name) === slot) slots().delete(name);
      }
    })();
    slot.running = run;
    slots().set(name, slot);
    return run;
  };

  return (...args: A): Promise<T> => {
    const slot = slots().get(name);
    if (!slot) return begin(args);
    slot.next ??= slot.running.then(
      () => begin(args),
      () => begin(args),
    );
    return slot.next as Promise<T>;
  };
}
