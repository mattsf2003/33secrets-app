import { createFileRoute } from "@tanstack/react-router";
import { requireUserId, UnauthorizedError } from "@/lib/auth/verify.server";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import { getSql, withTransaction } from "@/lib/db";
import { HistoryConflict } from "@/lib/history";
import {
  historyOperation,
  historyRequest,
  upload,
  download,
  collectFiles,
} from "@/lib/history.server";
import { privateStorage } from "@/lib/history-storage.server";

function reply(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
}

async function handle({ request }: { request: Request }) {
  try {
    assertSameSiteRequest();
    const user = await requireUserId();
    // Guard a tab whose cookies changed underneath it. Never use this header as identity.
    if (request.headers.get("x-advisor-account") !== user)
      return reply(null, 401);
    if (!request.headers.get("content-type")?.startsWith("application/json"))
      return reply(null, 415);
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 4_000_000) return reply(null, 413);
    const result = historyRequest.safeParse(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    if (!result.success) return reply(null, 400);
    const action = result.data;
    if (action.action === "upload")
      return reply(
        await upload(await getSql(), user, action.file, privateStorage()),
      );
    if (action.action === "download")
      return reply(
        await download(await getSql(), user, action.id, privateStorage()),
      );
    const value = await withTransaction((sql) =>
      historyOperation(sql, user, action),
    );
    if (action.action === "save" || action.action === "remove") {
      // The database commit already revoked access. Retry failed object removal on future writes.
      try {
        await collectFiles(await getSql(), privateStorage());
      } catch {
        console.warn("Advisor file cleanup pending");
      }
    }
    return reply(value);
  } catch (error) {
    if (error instanceof CrossSiteRequestError) return reply(null, 403);
    if (error instanceof UnauthorizedError) return reply(null, 401);
    if (error instanceof HistoryConflict) return reply(null, 409);
    if (error instanceof SyntaxError) return reply(null, 400);
    return reply(null, 503);
  }
}

export const Route = createFileRoute("/api/history")({
  server: { handlers: { POST: handle } },
});
