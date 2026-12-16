import { getRequest } from "@tanstack/react-start/server";
import { auth } from "./server";

export { authConfigured } from "./server";

export class UnauthorizedError extends Error {
  readonly status = 401;
  constructor() {
    super("Unauthorized");
    this.name = "UnauthorizedError";
  }
}

export type VerifiedUser = { id: string; email: string };

// Only the server-verified session cookie establishes a customer identity.
export async function getSessionUser(): Promise<VerifiedUser | null> {
  if (!auth) return null;
  const session = await auth.api.getSession({ headers: getRequest().headers });
  if (!session?.user) return null;
  return { id: session.user.id, email: session.user.email };
}

export async function requireUserId(): Promise<string> {
  const user = await getSessionUser();
  if (!user) throw new UnauthorizedError();
  return user.id;
}
