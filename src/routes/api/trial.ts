import { createFileRoute } from "@tanstack/react-router";
import { getSessionUser } from "@/lib/auth/verify.server";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import { readOrStartTrial } from "@/lib/guest.server";

export const Route = createFileRoute("/api/trial")({
  server: {
    handlers: {
      GET: async () => {
        const headers = {
          "Cache-Control": "private, no-store",
          Vary: "Cookie",
        };
        try {
          assertSameSiteRequest();
          const user = await getSessionUser();
          const status = await readOrStartTrial(user?.id);
          return Response.json(status, { headers });
        } catch (error) {
          return Response.json(
            { error: "Trial status unavailable." },
            {
              status: error instanceof CrossSiteRequestError ? 403 : 503,
              headers,
            },
          );
        }
      },
    },
  },
});
