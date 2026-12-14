import { NotificationType } from '@prisma/client';

import { isEmailScenarioEnabledByDefault } from './email.policy';
import { buildVerificationVisitEmailDetails } from './verification-visit-email';

describe('verification visit emails', () => {
  it.each([
    'VERIFICATION_PHYSICAL_REQUIRED',
    'VERIFICATION_VISIT_PROPOSED',
    'VERIFICATION_VISIT_CONFIRMED',
    'VERIFICATION_VISIT_WITHDRAWN',
    'VERIFICATION_VISIT_REMINDER',
  ])('sends %s by email by default', (type) => {
    expect(isEmailScenarioEnabledByDefault(`notification.${type}`)).toBe(true);
  });

  it('documents approval email states the next stage', () => {
    const rows = buildVerificationVisitEmailDetails(
      NotificationType.VERIFICATION_PHYSICAL_REQUIRED,
      { videoCallAllowed: true },
    );
    expect(rows.map((row) => row.label)).toEqual([
      'Status',
      'Next step',
      'What happens next',
    ]);
    expect(rows[1].value).toContain('video call');
  });

  it('a video call offer lists each option, the link and how to prepare', () => {
    const rows = buildVerificationVisitEmailDetails(
      NotificationType.VERIFICATION_VISIT_PROPOSED,
      {
        mode: 'VIDEO_CALL',
        meetingUrl: 'https://meet.example.com/abc',
        windows: [
          { startAt: '2026-12-16T09:00:00.000Z', endAt: '2026-12-16T09:30:00.000Z' },
          { startAt: '2026-12-17T13:00:00.000Z', endAt: '2026-12-17T13:30:00.000Z' },
        ],
      },
    );
    const labels = rows.map((row) => row.label);
    expect(labels).toEqual(
      expect.arrayContaining(['Method', 'Option 1', 'Option 2', 'Call link', 'How to prepare', 'Your options']),
    );
    expect(rows.find((row) => row.label === 'Method')?.value).toMatch(/video/i);
    expect(rows.find((row) => row.label === 'Call link')?.href).toBe('https://meet.example.com/abc');
  });

  it('never renders a non-https call link', () => {
    const rows = buildVerificationVisitEmailDetails(
      NotificationType.VERIFICATION_VISIT_CONFIRMED,
      { mode: 'VIDEO_CALL', meetingUrl: 'javascript:alert(1)', audience: 'BRAND' },
    );
    expect(rows.find((row) => row.label === 'Call link')).toBeUndefined();
  });

  it('ignores unrelated notification types', () => {
    expect(
      buildVerificationVisitEmailDetails(NotificationType.ORDER_PLACED, {}),
    ).toEqual([]);
  });
});
