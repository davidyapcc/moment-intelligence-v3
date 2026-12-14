/** Days are Malaysian ones (UTC+8, no daylight saving), where the business and its buyers are (ADR 0017). */

const MYT_OFFSET_MS = 8 * 60 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

/** The day an instant falls on in Malaysia, as `YYYY-MM-DD`. */
export const malaysianDay = (at: Date): string => new Date(at.getTime() + MYT_OFFSET_MS).toISOString().slice(0, 10);

const startOfDay = (day: string) => new Date(`${day}T00:00:00+08:00`);

/** A `placedAt` filter over whole Malaysian days, both ends included; either end may be left open. */
export const placedBetween = (from?: string, to?: string) => ({
  gte: from ? startOfDay(from) : undefined,
  lt: to ? new Date(startOfDay(to).getTime() + DAY_MS) : undefined,
});
