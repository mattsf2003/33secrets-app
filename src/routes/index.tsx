import { useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { AdvisorApp } from "@/components/advisor-app";
import { rememberSessionExpiry } from "@/lib/auth/client";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { useAdvisor } from "@/lib/store";

export const Route = createFileRoute("/")({ component: Home });

function Home() {
  const { user, isPending } = useCurrentUserState();
  const storageKey = user ? "33secrets-ai:" + user.id : "33secrets-ai";
  const [loadedKey, setLoadedKey] = useState<string>();

  useEffect(() => {
    if (isPending) return;
    // A session can also change in another tab. Never merge two identities'
    // history or late transcription results in the same live Zustand store.
    if (loadedKey && loadedKey !== storageKey) {
      if (storageKey === "33secrets-ai") rememberSessionExpiry();
      window.location.reload();
      return;
    }
    if (loadedKey) return;
    useAdvisor.persist.setOptions({ name: storageKey });
    let cancelled = false;
    async function load() {
      try {
        await useAdvisor.persist.rehydrate();
      } catch {
        // Storage can be unavailable in a private browser.
      }
      if (!cancelled) setLoadedKey(storageKey);
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [isPending, loadedKey, storageKey]);

  if (isPending || loadedKey !== storageKey) {
    return (
      <div className="grid min-h-dvh place-items-center" role="status">
        Opening advisor…
      </div>
    );
  }
  return <AdvisorApp />;
}
