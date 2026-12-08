import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Loads data on mount, on reload(), and every `pollMs` while `poll(data)` says so. Keeps the last
 * data while reloading; a response that arrives after a newer request was made is dropped.
 */
export function useData<T>(load: () => Promise<T>, deps: unknown[] = [], options: { pollMs?: number; poll?: (data: T) => boolean } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const reload = useCallback(() => {
    const request = ++latest.current;
    load()
      .then((value) => {
        if (request !== latest.current) return;
        setData(value);
        setError(null);
      })
      .catch((e: unknown) => {
        if (request === latest.current) setError(e instanceof Error ? e.message : String(e));
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => {
    setData(null);
    reload();
  }, [reload]);

  const { pollMs, poll } = options;
  const polling = data !== null && pollMs !== undefined && poll !== undefined && poll(data);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(reload, pollMs);
    return () => clearInterval(timer);
  }, [polling, pollMs, reload]);

  return { data, error, reload };
}
