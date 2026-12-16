import { useCallback, useEffect, useRef, useState } from "react";
import { isFreeResponseCap } from "./free-responses";
import type { TrialStatus } from "./trial.server";

async function readTrial(signal: AbortSignal): Promise<TrialStatus> {
  const response = await fetch("/api/trial", { cache: "no-store", signal });
  if (!response.ok) throw new Error("Trial unavailable");
  const status = await response.json();
  if (
    !isFreeResponseCap(status?.freeResponseCap) ||
    !isFreeResponseCap(status.remaining) ||
    !["trial", "admin", "paid", "transferred"].includes(status.access)
  ) {
    throw new Error("Invalid trial status");
  }
  return status;
}

export function useTrialLimit() {
  const [trial, setTrial] = useState<TrialStatus>();
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);

  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    try {
      // Serialize cookie initialization when two tabs first open together.
      const status = navigator.locks
        ? await navigator.locks.request(
            "33secrets-trial",
            { signal: controller.signal },
            () => readTrial(controller.signal),
          )
        : await readTrial(controller.signal);
      if (request.current === controller) {
        setTrial(status);
        setFailed(false);
        return status;
      }
    } catch {
      if (request.current === controller) setFailed(true);
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    }
  }, []);

  const afterReply = useCallback(() => {
    channel.current?.postMessage("refresh");
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const check = () => {
      if (!document.hidden && !request.current) void refresh();
    };
    check();
    if (typeof BroadcastChannel !== "undefined") {
      channel.current = new BroadcastChannel("33secrets-trial");
      channel.current.onmessage = check;
    }
    const timer = window.setInterval(check, 60000);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      request.current?.abort();
      request.current = null;
      channel.current?.close();
      channel.current = null;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [refresh]);
  return { trial, failed, refresh, afterReply };
}
