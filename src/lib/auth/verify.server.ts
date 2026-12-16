import { getRequest } from "@tanstack/react-start/server";
import { auth } from "./server";
import { hasPermission, type AdminPermission, type Role } from "./permissions";

export { authConfigured } from "./server";

export class UnauthorizedError extends Error {
  readonly status = 401;
  constructor() {
    super("Unauthorized");
    this.name = "UnauthorizedError";
  }
}

export type VerifiedUser = { id: string; email: string; role: Role };

// Only the server-verified session cookie establishes a customer identity.
export async function getSessionUser(): Promise<VerifiedUser | null> {
  if (!auth) return null;
  const session = await auth.api.getSession({
    headers: getRequest().headers,
    query: { disableCookieCache: true },
  });
  if (!session?.user) return null;
  const { id, email, role } = session.user;
  return { id, email, role };
}

// The operation chooses the permission. A client never supplies its own role.
export async function requirePermission(permission: AdminPermission) {
  const user = await getSessionUser();
  if (!user) throw new UnauthorizedError();
  if (!hasPermission(user.role, permission)) throw new ForbiddenError();
  return user;
}

export class ForbiddenError extends Error {
  readonly status = 403;
  constructor() {
    super("Administrator access required");
    this.name = "ForbiddenError";
  }
}

export async function requireUserId(): Promise<string> {
  const user = await getSessionUser();
  if (!user) throw new UnauthorizedError();
  return user.id;
}
