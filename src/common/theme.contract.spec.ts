import { normalizeThemePreference } from './theme.contract';

describe('theme preference defaults', () => {
  it.each([undefined, null, '', 'invalid'])('defaults missing or invalid preference %p to Light', (input) => {
    expect(normalizeThemePreference(input)).toBe('light');
  });

  it.each(['light', 'dark', 'system'])('preserves an existing explicit preference %s', (input) => {
    expect(normalizeThemePreference(input)).toBe(input);
  });
});
