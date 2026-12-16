import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { getSql } from "@/lib/db";
import { changeRole, listAdministrators } from "@/lib/auth/roles.server";
import {
  ForbiddenError,
  requirePermission,
  UnauthorizedError,
} from "@/lib/auth/verify.server";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";

const change = z
  .object({
    id: z.string().trim().min(1).max(128),
    email: z.string().trim().email().max(254),
    role: z.enum(["customer", "admin"]),
  })
  .strict();

function reply(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

async function handle({ request }: { request: Request }) {
  try {
    assertSameSiteRequest();
    const writing = request.method === "POST";
    const actor = await requirePermission(
      writing ? "administrators:manage" : "administrators:read",
    );
    const sql = await getSql();
    if (writing) {
      if (request.headers.get("origin") !== new URL(request.url).origin) {
        return reply({ error: "Invalid request origin." }, 403);
      }
      if (
        request.headers.get("content-type")?.split(";")[0] !==
        "application/json"
      ) {
        return reply({ error: "Expected JSON." }, 415);
      }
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
  } catch (error) {
    if (error instanceof UnauthorizedError)
      return reply({ error: "Sign in to continue." }, 401);
    if (
      error instanceof ForbiddenError ||
      error instanceof CrossSiteRequestError
    ) {
      return reply({ error: "Administrator access required." }, 403);
    }
    return reply(
      { error: "Administrator access is temporarily unavailable." },
      500,
    );
  }
}

export const Route = createFileRoute("/api/admin/roles")({
  server: { handlers: { GET: handle, POST: handle } },
});
