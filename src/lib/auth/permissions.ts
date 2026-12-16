export const roleField = {
  type: ["customer", "admin"] as ["customer", "admin"],
  required: true,
  defaultValue: "customer",
  input: false,
} as const;

export type Role = (typeof roleField.type)[number];

const adminPermissions = [
  "administrators:read",
  "administrators:manage",
  "pricing:manage",
  "promotions:manage",
  "trial:manage",
] as const;

export type AdminPermission = (typeof adminPermissions)[number];

export function hasPermission(
  role: Role | undefined,
  permission: AdminPermission,
) {
  return role === "admin" && adminPermissions.includes(permission);
}
