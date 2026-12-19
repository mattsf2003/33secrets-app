import { protectedFetch } from "@/lib/auth/session-refresh";

export async function checkoutRequest(body: unknown, signal?: AbortSignal) {
  let response, data;
  try {
    response = await protectedFetch("/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      signal,
    });
    data = await response.json();
  } catch {
    throw new Error(
      "We couldn’t connect to checkout. Check your connection and try again.",
    );
  }
  if (!response.ok) throw new Error(data.error ?? "Checkout is unavailable.");
  return data;
}
