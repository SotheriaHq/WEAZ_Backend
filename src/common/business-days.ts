/**
 * Business days are Monday to Friday in a given time zone, Africa/Lagos by
 * default. Public holidays are not counted as closed days.
 */

export const BUSINESS_DAY_TIME_ZONE = 'Africa/Lagos';

const DAY_MS = 24 * 60 * 60 * 1000;

const weekdayFormatters = new Map<string, Intl.DateTimeFormat>();

function weekdayIn(date: Date, timeZone: string): string {
  let formatter = weekdayFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
    });
    weekdayFormatters.set(timeZone, formatter);
  }
  return formatter.format(date);
}

export function isBusinessDay(
  date: Date,
  timeZone: string = BUSINESS_DAY_TIME_ZONE,
): boolean {
  const weekday = weekdayIn(date, timeZone);
  return weekday !== 'Sat' && weekday !== 'Sun';
}

/**
 * Moves `start` forward by `days` business days and keeps its time of day.
 * A start on a weekend counts from the next Monday, so Saturday plus one
 * business day is Monday at the same time. The time zone must have no
 * daylight-saving change, as is the case for Africa/Lagos.
 */
export function addBusinessDays(
  start: Date,
  days: number,
  timeZone: string = BUSINESS_DAY_TIME_ZONE,
): Date {
  let cursor = start.getTime();
  let counted = 0;
  while (counted < days) {
    cursor += DAY_MS;
    if (isBusinessDay(new Date(cursor), timeZone)) counted += 1;
  }
  return new Date(cursor);
}
