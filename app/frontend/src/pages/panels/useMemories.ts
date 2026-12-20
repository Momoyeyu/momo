import {useCallback, useEffect, useRef, useState} from "react";
import type {Memory} from "../../lib/types";
import {listMemories} from "../../services/memoryClient";

type Page = {items: Memory[]; status: "loading" | "ready" | "failed"};

/** Keep the last confirmed list across refreshes. The first-meeting guide
 * polls until it can point at the saved name. No overlapping or stale reads. */
export function useMemories(poll: boolean, memoryId?: string) {
  const [page, setPage] = useState<Page>({items: [], status: "loading"});
  const pending = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    if (!mounted.current) return;
    pending.current?.abort();
    const request = pending.current = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    try {
      const items = await listMemories(signal);
      if (!request.signal.aborted) setPage({items, status:"ready"});
    } catch {
      if (!request.signal.aborted) setPage(previous=>({...previous, status:"failed"}));
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = poll ? setInterval(()=>{if (!pending.current) void refresh();}, 1000) : undefined;
    return () => {
      clearInterval(timer);
      mounted.current = false;
      pending.current?.abort();
    };
  }, [refresh, poll, memoryId]);
  return {...page, refresh};
}
