import { addBusinessDays, isBusinessDay } from './business-days';

describe('business days (Africa/Lagos)', () => {
  it('treats Saturday and Sunday in Lagos as closed', () => {
    // 2026-12-26 is a Saturday, 2026-12-28 a Monday.
    expect(isBusinessDay(new Date('2026-12-26T10:00:00+01:00'))).toBe(false);
    expect(isBusinessDay(new Date('2026-12-27T10:00:00+01:00'))).toBe(false);
    expect(isBusinessDay(new Date('2026-12-28T10:00:00+01:00'))).toBe(true);
    // 23:30 UTC on a Friday is already Saturday in Lagos.
    expect(isBusinessDay(new Date('2026-12-25T23:30:00Z'))).toBe(false);
  });

  it('skips the weekend and keeps the time of day', () => {
    // Friday 10:00 plus 7 business days is the Tuesday after next, 10:00.
    expect(
      addBusinessDays(new Date('2026-12-25T10:00:00+01:00'), 7).toISOString(),
    ).toBe(new Date('2027-01-05T10:00:00+01:00').toISOString());
    // Wednesday plus 7 business days crosses one weekend.
    expect(
      addBusinessDays(new Date('2026-12-23T15:45:00+01:00'), 7).toISOString(),
    ).toBe(new Date('2027-01-01T15:45:00+01:00').toISOString());
  });

  it('counts a weekend start from the next Monday', () => {
    expect(
      addBusinessDays(new Date('2026-12-26T09:00:00+01:00'), 1).toISOString(),
    ).toBe(new Date('2026-12-28T09:00:00+01:00').toISOString());
    expect(
      addBusinessDays(new Date('2026-12-27T09:00:00+01:00'), 7).toISOString(),
    ).toBe(new Date('2027-01-05T09:00:00+01:00').toISOString());
  });
});
