import { protectedFetch } from "@/lib/auth/session-refresh";

export async function checkoutRequest(body: unknown, signal?: AbortSignal) {
  const response = await protectedFetch("/api/billing/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Checkout is unavailable.");
  return data;
}
