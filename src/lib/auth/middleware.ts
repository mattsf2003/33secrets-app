import { createMiddleware } from "@tanstack/react-start";

// Use for protected server functions. The advisor remains accessible to guests.
export const authMiddleware = createMiddleware({ type: "function" }).server(
  async ({ next }) => {
    const { assertSameSiteRequest } = await import("./isolation.server");
    const { requireUserId } = await import("./verify.server");
    assertSameSiteRequest();
    return next({ context: { userId: await requireUserId() } });
  },
);

// Advisor functions allow anonymous visitors. Never accept an identity, role
// or subscription from their request body.
export const advisorMiddleware = createMiddleware({ type: "function" }).server(
  async ({ next }) => {
    const { assertSameSiteRequest } = await import("./isolation.server");
    const { getSessionUser } = await import("./verify.server");
    assertSameSiteRequest();
    const user = await getSessionUser();
    return next({ context: { userId: user?.id } });
  },
);
