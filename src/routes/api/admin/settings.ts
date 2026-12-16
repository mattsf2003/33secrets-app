import { createFileRoute } from "@tanstack/react-router";
import { adminReply, adminRequest } from "@/lib/auth/admin-request.server";
import {
  getSettings,
  settingsChange,
  updateSettings,
} from "@/lib/settings.server";

function handle({ request }: { request: Request }) {
  return adminRequest(request, "trial:manage", async (sql, actor) => {
    if (request.method === "GET") return adminReply(await getSettings(sql));
    const input = settingsChange.safeParse(
      await request.json().catch(() => null),
    );
    if (!input.success)
      return adminReply(
        { error: "Check the free response limit and settings revision." },
        400,
      );
    const updated = await updateSettings(sql, actor.id, input.data);
    if (!updated)
      return adminReply(
        {
          error:
            "Settings changed. Reload the current limit before editing again.",
        },
        409,
      );
    return adminReply(updated);
  });
}

export const Route = createFileRoute("/api/admin/settings")({
  server: { handlers: { GET: handle, POST: handle } },
});
