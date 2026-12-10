const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Time source for workflow step execution; scripts may pin it to make quiet-hour checks deterministic. */
export const workflowClock = {
  now: (): Date => new Date()
};

export interface IstParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
  dateKey: string;
}

export function istParts(date: Date = new Date()): IstParts {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const day = ist.getUTCDate();
  return {
    year,
    month,
    day,
    hour: ist.getUTCHours(),
    minute: ist.getUTCMinutes(),
    weekday: ist.getUTCDay(),
    dateKey: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  };
}

/** The instant when the IST wall clock reads `hour:00` on the IST day of `base` shifted by `dayOffset`. */
export function istAt(base: Date, hour: number, dayOffset = 0): Date {
  const p = istParts(base);
  return new Date(Date.UTC(p.year, p.month - 1, p.day + dayOffset, hour, 0, 0) - IST_OFFSET_MS);
}

export function istStartOfDay(base: Date = new Date(), dayOffset = 0): Date {
  return istAt(base, 0, dayOffset);
}

/** Midnight UTC of the IST calendar date, matching Postgres DATE columns such as Invoice.dueDate. */
export function istDateAsUtcDate(base: Date = new Date(), dayOffset = 0): Date {
  const p = istParts(new Date(base.getTime() + dayOffset * DAY_MS));
  return new Date(`${p.dateKey}T00:00:00.000Z`);
}

export function isIstQuietHours(date: Date = new Date(), startHour = 22, endHour = 8): boolean {
  const { hour } = istParts(date);
  return hour >= startHour || hour < endHour;
}

/** Next IST 08:00 (or the given hour) at or after `date`. */
export function nextIstHour(date: Date, hour: number): Date {
  const today = istAt(date, hour);
  return today.getTime() > date.getTime() ? today : istAt(date, hour, 1);
}

export function formatIstDate(date: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  }).format(date);
}
