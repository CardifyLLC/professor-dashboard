import { pacificMidnightToUtc, nextCalendarDate } from './orderDates.mjs';

// A date is required before any order artwork is read. Both bounds are
// Pacific midnights, so daylight-saving days can span 23 or 25 hours.
export function batcherOrderDateRange(date) {
  if (date === '' || date === null || date === undefined) return null;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Choose a valid order date.');
  const [year, month, day] = date.split('-').map(Number);
  if (year < 1000 || new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) !== date) throw new Error('Choose a valid order date.');
  return { start: pacificMidnightToUtc(date).toISOString(), end: pacificMidnightToUtc(nextCalendarDate(date)).toISOString() };
}
