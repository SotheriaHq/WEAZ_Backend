import {
  findWindow,
  formatVisitWindow,
  normalizeWindowInput,
  parseStoredWindows,
  upcomingWindows,
} from './visit-windows';

const NOW = new Date('2026-12-14T08:00:00.000Z');
const iso = (hoursFromNow: number) =>
  new Date(NOW.getTime() + hoursFromNow * 60 * 60 * 1000).toISOString();

describe('visit windows', () => {
  const options = {
    requireEnd: true,
    min: 2,
    max: 6,
    now: NOW,
    subject: 'call times',
  };

  it('reads legacy string offers and new window offers in time order', () => {
    expect(parseStoredWindows([iso(10), iso(5)])).toEqual([
      { startAt: iso(5), endAt: null },
      { startAt: iso(10), endAt: null },
    ]);
    expect(
      parseStoredWindows([{ startAt: iso(3), endAt: iso(4) }, 'not a date']),
    ).toEqual([{ startAt: iso(3), endAt: iso(4) }]);
    expect(parseStoredWindows(null)).toEqual([]);
  });

  it('accepts valid call windows and sorts them', () => {
    const windows = normalizeWindowInput(
      [
        { startAt: iso(30), endAt: iso(31) },
        { startAt: iso(5), endAt: iso(6) },
      ],
      options,
    );
    expect(windows.map((window) => window.startAt)).toEqual([iso(5), iso(30)]);
  });

  it.each([
    [[{ startAt: iso(-1), endAt: iso(1) }, { startAt: iso(5), endAt: iso(6) }], 'Option 1: that time has already passed'],
    [[{ startAt: iso(5) }, { startAt: iso(8), endAt: iso(9) }], 'Option 1: add an end time for the call.'],
    [[{ startAt: iso(5), endAt: iso(4) }, { startAt: iso(8), endAt: iso(9) }], 'Option 1: the end time must be later than the start time.'],
    [[{ startAt: iso(5), endAt: iso(15) }, { startAt: iso(20), endAt: iso(21) }], 'within 8 hours'],
    [[{ startAt: iso(5), endAt: iso(6) }, { startAt: iso(5), endAt: iso(7) }], 'Remove the duplicate.'],
    [[{ startAt: iso(5), endAt: iso(7) }, { startAt: iso(6), endAt: iso(8) }], 'overlap'],
    [[{ startAt: iso(5), endAt: iso(6) }], 'Offer at least 2 call times'],
  ])('refuses an invalid offer with a fixable message (%#)', (input, message) => {
    expect(() => normalizeWindowInput(input as any, options)).toThrow(message);
  });

  it('only matches an offered window at the same instant', () => {
    const offered = parseStoredWindows([{ startAt: iso(5), endAt: iso(6) }]);
    expect(findWindow(offered, new Date(iso(5)).toString())).toBeDefined();
    expect(findWindow(offered, iso(7))).toBeUndefined();
  });

  it('hides windows that have started', () => {
    const offered = parseStoredWindows([iso(-1), iso(2)]);
    expect(upcomingWindows(offered, NOW)).toEqual([
      { startAt: iso(2), endAt: null },
    ]);
  });

  it('formats one day with a start and end time in West Africa Time', () => {
    expect(
      formatVisitWindow('2026-12-16T09:00:00.000Z', '2026-12-16T09:30:00.000Z'),
    ).toMatch(/16 Dec 2026, 10:00.10:30 WAT$/);
    expect(formatVisitWindow('nonsense')).toBeNull();
  });
});
