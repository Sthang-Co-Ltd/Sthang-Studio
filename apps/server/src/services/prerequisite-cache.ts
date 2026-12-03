/** Bounded process-local reuse for deterministic prerequisites, never AI answers.
 * Invalidation retires both stored values and in-flight publication. Callers of
 * retired work join the current generation instead of consuming an old result.
 */
export function createPrerequisiteCache<Key, Value>(options: { maxEntries: number; ttlMs: number; now?: () => number }) {
  const now = options.now || (() => Date.now());
  let generation = 0;
  const values = new Map<Key, { at: number; value: Value }>();
  const pending = new Map<Key, { generation: number; promise: Promise<Value> }>();
  return {
    invalidate() {
      generation += 1;
      values.clear();
      pending.clear();
    },
    async read(key: Key, load: () => Promise<Value>, { staleWhileRevalidate = false } = {}): Promise<Value> {
      for (;;) {
        const cached = values.get(key);
        if (cached && now() - cached.at < options.ttlMs) return cached.value;
        let entry = pending.get(key);
        if (!entry) {
          const started = generation;
          const promise = Promise.resolve().then(load).then((value) => {
            if (generation === started) {
              for (const [oldKey, old] of values) if (now() - old.at >= options.ttlMs) values.delete(oldKey);
              if (values.size >= options.maxEntries) values.delete(values.keys().next().value!);
              values.set(key, { at: now(), value });
            }
            return value;
          }).finally(() => {
            if (generation === started) pending.delete(key);
          });
          entry = { generation, promise };
          pending.set(key, entry);
        }
        if (cached && staleWhileRevalidate) {
          void entry.promise.catch(() => {});
          return cached.value;
        }
        try {
          const value = await entry.promise;
          if (entry.generation !== generation) continue;
          return value;
        } catch (error) {
          if (entry.generation !== generation) continue;
          throw error;
        }
      }
    },
  };
}
