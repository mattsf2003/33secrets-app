import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  adminReply as reply,
  adminRequest,
} from "@/lib/auth/admin-request.server";
import { changeRole, listAdministrators } from "@/lib/auth/roles.server";

const change = z
  .object({
    id: z.string().trim().min(1).max(128),
    email: z.string().trim().email().max(254),
    role: z.enum(["customer", "admin"]),
  })
  .strict();

function handle({ request }: { request: Request }) {
  const writing = request.method === "POST";
  return adminRequest(
    request,
    writing ? "administrators:manage" : "administrators:read",
    async (sql, actor) => {
      if (writing) {
        const input = change.safeParse(await request.json().catch(() => null));
        if (!input.success)
          return reply({ error: "Check the account ID, email and role." }, 400);
        if (input.data.id === actor.id)
          return reply({ error: "You cannot change your own role." }, 403);
        if (!(await changeRole(sql, actor.id, input.data))) {
          return reply(
            {
              error:
                "No matching account with a different role. Check the email and account ID.",
            },
            409,
          );
        }
      }
      return reply({ administrators: await listAdministrators(sql) });
    },
  );
}

export const Route = createFileRoute("/api/admin/roles")({
  server: { handlers: { GET: handle, POST: handle } },
});
