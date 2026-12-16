import { useCallback, useEffect, useRef, useState } from "react";
import { isFreeResponseCap } from "./free-responses";

// A tab returning from the dashboard should immediately see the new limit.
// Visible tabs also refresh once a minute for saves made on other devices.
export function useTrialLimit() {
  const [cap, setCap] = useState<number>();
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (document.hidden || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch("/api/trial", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      const { freeResponseCap } = await response.json();
      if (!isFreeResponseCap(freeResponseCap)) throw new Error();
      if (request.current === controller) {
        setCap(freeResponseCap);
        setFailed(false);
      }
    } catch {
      if (request.current === controller) setFailed(true);
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      request.current?.abort();
      request.current = null;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refresh]);
  return { cap, failed, refresh };
}
