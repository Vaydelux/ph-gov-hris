/** Convert an instant to the Philippine business date represented as a UTC-midnight SQL DATE. */
export function workforceDay(now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find(p => p.type === type)?.value;
  return new Date(part("year") + "-" + part("month") + "-" + part("day") + "T00:00:00Z");
}
