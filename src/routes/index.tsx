import { useEffect } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { AdvisorApp } from "@/components/advisor-app";
import { useAdvisor } from "@/lib/store";

export const Route = createFileRoute("/")({ component: Home });

function Home() {
  useEffect(() => {
    const load = async () => {
      try {
        await useAdvisor.persist.rehydrate();
      } catch {
        /* Embedded previews can block storage. The chat still opens. */
      }
    };
    void load();
  }, []);

  return <AdvisorApp />;
}
