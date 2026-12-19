// Billing and promotion timestamps are Unix seconds. Use the device's locale
// and zone by default, including the offset in effect on the scheduled date.
export function formatBillingDate(
  seconds: number,
  { locale, timeZone }: { locale?: string; timeZone?: string } = {},
) {
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone,
  }).format(seconds * 1000);
}
