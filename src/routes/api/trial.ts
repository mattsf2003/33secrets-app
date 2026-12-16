import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { getTrialLimit } from "@/lib/settings.server";

// The advisor is available to guests. Only expose the effective allowance.
export const Route = createFileRoute("/api/trial")({
  server: {
    handlers: {
      GET: async () => {
        const headers = { "Cache-Control": "no-store" };
        try {
          const freeResponseCap = await getTrialLimit(await getSql());
          return Response.json({ freeResponseCap }, { headers });
        } catch {
          return Response.json(
            { error: "Trial limit unavailable." },
            { status: 503, headers },
          );
        }
      },
    },
  },
});
