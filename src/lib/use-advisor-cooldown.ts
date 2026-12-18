import { useEffect, useState } from "react";

// Share only a deadline across tabs, never a prompt or a user's identity.
const key = "33secrets-advisor-retry-at";

function readDeadline() {
  try {
    const until = Number(localStorage.getItem(key));
    return Number.isSafeInteger(until) && until > Date.now() ? until : 0;
  } catch {
    return 0;
  }
}

export function useAdvisorCooldown() {
  const [until, setUntil] = useState(readDeadline);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    function update(event: StorageEvent) {
      if (event.key === key) {
        setNow(Date.now());
        setUntil((previous) => Math.max(previous, readDeadline()));
      }
    }
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, []);

  useEffect(() => {
    if (!until) return;
    const tick = () => {
      const time = Date.now();
      setNow(time);
      if (time >= until) setUntil(0);
    };
    const timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [until]);

  function start(seconds: number) {
    const time = Date.now();
    const deadline = Math.max(until, readDeadline(), time + seconds * 1000);
    setNow(time);
    setUntil(deadline);
    try {
      localStorage.setItem(key, String(deadline));
    } catch {
      /* The in-tab countdown still works in private browsing. */
    }
  }

  return { start, until, seconds: Math.max(0, Math.ceil((until - now) / 1000)) };
}
