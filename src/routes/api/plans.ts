import { requireBillingConfig, stripeLive } from "@/lib/stripe-config.server";
import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { getQuote, promoCode } from "@/lib/promotions.server";

async function handle({ request }: { request: Request }) {
  const headers = { "Cache-Control": "private, no-store" };
  let code: string | null = null;
  if (request.method === "POST") {
    if (
      request.headers.get("origin") !== new URL(request.url).origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/json"
    )
      return new Response(null, { status: 403, headers });
    const body = await request.json().catch(() => null);
    const parsed = promoCode.safeParse(body?.code);
    if (!parsed.success)
      return Response.json(
        { error: "Invalid code." },
        { status: 400, headers },
      );
    code = parsed.data;
  }
  try {
    const sql = await getSql();
    const { mode } = await requireBillingConfig(sql);
    return Response.json(
      { ...(await getQuote(sql, code)), live: stripeLive(mode) },
      { headers },
    );
  } catch {
    return Response.json(
      { error: "Pricing unavailable." },
      { status: 503, headers },
    );
  }
}
export const Route = createFileRoute("/api/plans")({
  server: { handlers: { GET: handle, POST: handle } },
});
