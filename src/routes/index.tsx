import { useEffect, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { toast } from "sonner";
import { AdvisorApp } from "@/components/advisor-app";
import { rememberSessionExpiry } from "@/lib/auth/client";
import { requestSessionCheck } from "@/lib/auth/session-refresh";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { useAdvisor } from "@/lib/store";
import { EMPTY_MEMORY } from "@/lib/memory";
import {
  accountKey,
  guestKey,
  importHistory,
  clearAccountDrafts,
} from "@/lib/history-import";
import { historyApi, HistorySessionChanged } from "@/lib/history";
import { createReplica } from "@/lib/history-sync";

export const Route = createFileRoute("/")({ component: Home });

function Home() {
  const { user, isPending } = useCurrentUserState();
  const account = user?.id;
  const storageKey = account ? accountKey(account) : guestKey;
  const identity = useRef<string>(undefined);
  const [loadedKey, setLoadedKey] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useRef(() => {});
  const paused = useRef(false);

  useEffect(() => {
    if (isPending) return;
    if (identity.current && identity.current !== storageKey) {
      if (storageKey === guestKey) rememberSessionExpiry();
      try {
        clearAccountDrafts();
      } catch {
        /* Storage is optional. */
      }
      window.location.reload();
      return;
    }
    identity.current = storageKey;
    useAdvisor.persist.setOptions({
      name: storageKey,
      ...(account ? { partialize: () => ({}) } : {}),
    });
    let stopped = false;
    if (!account) {
      void Promise.resolve(useAdvisor.persist.rehydrate()).finally(() => {
        if (!stopped) setLoadedKey(storageKey);
      });
      return () => {
        stopped = true;
      };
    }

    const replica = createReplica(
      historyApi(account),
      useAdvisor,
      (message) => toast(message),
      () => !stopped,
      () => !paused.current,
    );
    let pending = false,
      again = false,
      refresh = false;
    let timer: number | undefined, interval: number | undefined;
    let unsubscribe = () => {};
    function error(reason: unknown) {
      if (stopped) return;
      if (reason instanceof HistorySessionChanged) {
        requestSessionCheck();
        setLoadedKey(undefined);
      }
      setFailed(true);
    }
    async function sync(read = false) {
      if (stopped) return;
      refresh ||= read;
      if (pending) {
        again = true;
        return;
      }
      pending = true;
      try {
        do {
          again = false;
          const pull = refresh;
          refresh = false;
          await replica.sync(pull);
        } while (again && !stopped);
        if (!stopped) setFailed(false);
      } catch (reason) {
        error(reason);
      } finally {
        pending = false;
      }
    }
    function check() {
      if (!document.hidden) void sync(true);
      else if (replica.dirty()) void sync();
    }
    function warn(event: BeforeUnloadEvent) {
      if (replica.dirty()) {
        event.preventDefault();
        event.returnValue = true;
      }
    }
    async function load() {
      await importHistory(account!, replica.migrate);
      if (stopped) return;
      useAdvisor.setState({
        threads: [],
        memory: EMPTY_MEMORY,
        activeId: null,
      });
      await replica.pull(true);
      if (stopped) return;
      const selection = storageKey + "-active";
      try {
        const id = sessionStorage.getItem(selection);
        if (useAdvisor.getState().threads.some((t) => t.id === id))
          useAdvisor.getState().openThread(id);
      } catch {
        /* Start a new thread. */
      }
      retry.current = check;
      unsubscribe = useAdvisor.subscribe((state, prev) => {
        try {
          if (state.activeId !== prev.activeId) {
            if (state.activeId)
              sessionStorage.setItem(selection, state.activeId);
            else sessionStorage.removeItem(selection);
          }
        } catch {
          /* Selection is optional. */
        }
        if (!replica.dirty() && state.activeId === prev.activeId) return;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void sync(), 80);
      });
      interval = window.setInterval(check, 30000);
      window.addEventListener("online", check);
      window.addEventListener("focus", check);
      window.addEventListener("pageshow", check);
      document.addEventListener("visibilitychange", check);
      window.addEventListener("beforeunload", warn);
      setFailed(false);
      setLoadedKey(storageKey);
      if (useAdvisor.getState().activeId) void sync();
    }
    void load().catch(error);
    return () => {
      stopped = true;
      unsubscribe();
      window.clearInterval(interval);
      window.clearTimeout(timer);
      window.removeEventListener("online", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("beforeunload", warn);
    };
  }, [account, storageKey, isPending, attempt]);

  if (isPending || loadedKey !== storageKey)
    return (
      <div className="grid min-h-dvh place-items-center" role="status">
        {!isPending && failed ? (
          <div className="p-6 text-center">
            Couldn’t load your saved chats and memory.
            <button
              className="block mx-auto min-h-11 text-gold-light"
              onClick={() => {
                setFailed(false);
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </button>
          </div>
        ) : (
          "Opening advisor…"
        )}
      </div>
    );
  return (
    <AdvisorApp
      pauseRefresh={paused}
      retrySync={failed ? () => retry.current() : undefined}
    />
  );
}
