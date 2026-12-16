import { getSql, type Sql } from "@/lib/db";
import type { AdminPermission } from "./permissions";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "./isolation.server";
import {
  ForbiddenError,
  requirePermission,
  UnauthorizedError,
  type VerifiedUser,
} from "./verify.server";

export function adminReply(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

type Operation = (sql: Sql, actor: VerifiedUser) => Promise<Response>;

export async function adminRequest(
  request: Request,
  permission: AdminPermission,
  operation: Operation,
) {
  try {
    assertSameSiteRequest();
    const actor = await requirePermission(permission);
    if (request.method === "POST") {
      if (request.headers.get("origin") !== new URL(request.url).origin) {
        return adminReply({ error: "Invalid request origin." }, 403);
      }
      if (
        request.headers.get("content-type")?.split(";")[0] !==
        "application/json"
      ) {
        return adminReply({ error: "Expected JSON." }, 415);
      }
    }
    return await operation(await getSql(), actor);
  } catch (error) {
    if (error instanceof UnauthorizedError)
      return adminReply({ error: "Sign in to continue." }, 401);
    if (
      error instanceof ForbiddenError ||
      error instanceof CrossSiteRequestError
    ) {
      return adminReply({ error: "Administrator access required." }, 403);
    }
    return adminReply(
      { error: "Administration is temporarily unavailable." },
      500,
    );
  }
}
