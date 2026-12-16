import { createFileRoute } from "@tanstack/react-router";
import { auth } from "@/lib/auth/server";
import { resetRedirect } from "@/lib/auth/recovery.server";

async function handle({ request }: { request: Request }) {
  if (!auth) {
    return Response.json(
      { message: "Sign-in is unavailable." },
      { status: 503 },
    );
  }
  const response = await auth.handler(request);
  if (
    request.method === "GET" &&
    new URL(request.url).pathname.startsWith("/api/auth/reset-password/")
  )
    return resetRedirect(response);
  return response;
}

export const Route = createFileRoute("/api/auth/$")({
  server: { handlers: { GET: handle, POST: handle } },
});
