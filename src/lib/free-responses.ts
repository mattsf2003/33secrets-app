export const MAX_FREE_RESPONSE_CAP = 2_147_483_647; // PostgreSQL integer

export function isFreeResponseCap(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_FREE_RESPONSE_CAP
  );
}

export function remainingResponses(cap: number, used: number) {
  return Math.max(0, cap - used);
}

export function trialLabel(cap: number, remaining: number) {
  if (cap === 0) return "Subscription required";
  return `${remaining} of ${cap} free ${cap === 1 ? "response" : "responses"} left`;
}
