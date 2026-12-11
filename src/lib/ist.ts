export const IST_TIME_ZONE = 'Asia/Kolkata';
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** IST calendar date (YYYY-MM-DD); matches the app's `istDateKey`. */
export function istDateKey(date: Date = new Date()): string {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** UTC instant of the most recent IST midnight at or before `date`. */
export function istDayStart(date: Date = new Date()): Date {
  const istMs = date.getTime() + IST_OFFSET_MS;
  return new Date(istMs - (istMs % DAY_MS) - IST_OFFSET_MS);
}

export function istHour(date: Date = new Date()): number {
  return new Date(date.getTime() + IST_OFFSET_MS).getUTCHours();
}

/** 0 = Sunday … 6 = Saturday, in IST. */
export function istWeekday(date: Date = new Date()): number {
  return new Date(date.getTime() + IST_OFFSET_MS).getUTCDay();
}

export function formatIst(date: Date): string {
  return date.toLocaleString('en-IN', { timeZone: IST_TIME_ZONE, dateStyle: 'medium', timeStyle: 'short' });
}
