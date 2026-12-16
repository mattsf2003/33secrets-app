import { useMemo } from "react";
import { authClient, authEnabled } from "./client";
import type { Role } from "./permissions";

/** Normalized user shape used across the app, auth on or off. */
export type AppUser = {
  id: string;
  role: Role;
  displayName: string | null;
  primaryEmail: string | null;
  emailVerified: boolean;
  profileImageUrl: string | null;
};

/** `useCurrentUserState()` result: the user plus the session-loading flag. */
export type CurrentUserState = {
  /** The user — `null` BOTH while the session loads and when signed out. */
  user: AppUser | null;
  /** True while the session is still resolving — don't treat `user: null` as signed out yet. */
  isPending: boolean;
};

const GUEST: CurrentUserState = { user: null, isPending: false };

export function useCurrentUserState(): CurrentUserState {
  if (!authEnabled) return GUEST;
  // eslint-disable-next-line react-hooks/rules-of-hooks -- authEnabled is constant for the app's lifetime
  return useSessionUserState();
}

function useSessionUserState(): CurrentUserState {
  const { data, isPending } = authClient.useSession();
  const id = data?.user.id;
  const role = data?.user.role === "admin" ? "admin" : "customer";
  const displayName = data?.user.name ?? null;
  const primaryEmail = data?.user.email ?? null;
  const emailVerified = data?.user.emailVerified === true;
  const profileImageUrl = data?.user.image ?? null;
  const user = useMemo<AppUser | null>(
    () =>
      id
        ? {
            id,
            role,
            displayName,
            primaryEmail,
            emailVerified,
            profileImageUrl,
          }
        : null,
    [id, role, displayName, primaryEmail, emailVerified, profileImageUrl],
  );
  return useMemo(() => ({ user, isPending }), [user, isPending]);
}

/**
 * Convenience view of `useCurrentUserState().user` for display (e.g.
 * `user?.displayName ?? "Guest"`). NOTE: `null` means *loading OR signed out* —
 * for redirects/guards use `useCurrentUserState()` and check `isPending`.
 */
export function useCurrentUser(): AppUser | null {
  return useCurrentUserState().user;
}
