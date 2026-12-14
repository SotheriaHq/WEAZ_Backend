import {
  formatVisitWindow,
  parseStoredWindows,
  visitModeLabel,
} from 'src/brand-verification/visit-windows';

export const VERIFICATION_VISIT_EMAIL_TYPES = new Set<string>([
  'VERIFICATION_PHYSICAL_REQUIRED',
  'VERIFICATION_VISIT_PROPOSED',
  'VERIFICATION_VISIT_CONFIRMED',
  'VERIFICATION_VISIT_RESCHEDULE_REQUESTED',
  'VERIFICATION_VISIT_RESCHEDULE_ACCEPTED',
  'VERIFICATION_VISIT_RESCHEDULE_DECLINED',
  'VERIFICATION_VISIT_WITHDRAWN',
  'VERIFICATION_VISIT_DECLINED',
  'VERIFICATION_VISIT_REMINDER',
  'VERIFICATION_VISIT_RESPONSE_DUE',
  'VERIFICATION_VISIT_OVERDUE',
  'VERIFICATION_VISIT_ASSIGNED',
  'VERIFICATION_VISIT_UNASSIGNED',
  'VERIFICATION_VIDEO_CALL_REQUESTED',
  'VERIFICATION_PHYSICAL_PASSED',
  'VERIFICATION_PHYSICAL_FAILED',
]);

export interface VerificationVisitEmailDetail {
  label: string;
  value: string;
  href?: string;
}

const PREPARE_IN_PERSON =
  'Have your workspace, tools, packaging and branding ready to show.';
const PREPARE_VIDEO =
  'Join from a quiet place with good light. Show your workstation, tools and work on camera.';

const text = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

const safeHttpsUrl = (value: unknown): string | null => {
  const raw = text(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
};

export function buildVerificationVisitEmailDetails(
  notificationType: string | undefined,
  payload: Record<string, unknown> | null | undefined,
): VerificationVisitEmailDetail[] {
  if (
    !notificationType ||
    !VERIFICATION_VISIT_EMAIL_TYPES.has(notificationType)
  ) {
    return [];
  }
  const data = payload ?? {};
  const details: VerificationVisitEmailDetail[] = [];
  const brandFacing =
    data.audience !== 'AGENT' &&
    ![
      'VERIFICATION_VISIT_RESCHEDULE_REQUESTED',
      'VERIFICATION_VISIT_RESPONSE_DUE',
      'VERIFICATION_VISIT_OVERDUE',
      'VERIFICATION_VISIT_ASSIGNED',
      'VERIFICATION_VISIT_UNASSIGNED',
      'VERIFICATION_VIDEO_CALL_REQUESTED',
    ].includes(notificationType);

  const brandName = text(data.brandName);
  if (!brandFacing && brandName) {
    details.push({ label: 'Brand', value: brandName });
  }

  if (notificationType === 'VERIFICATION_PHYSICAL_REQUIRED') {
    details.push({ label: 'Status', value: 'Documents approved' });
    details.push({
      label: 'Next step',
      value:
        data.videoCallAllowed === true
          ? 'A short verification visit, or a live video call'
          : 'A short verification visit',
    });
    details.push({
      label: 'What happens next',
      value:
        'You will get times to choose from on your Verification page and by email.',
    });
    return details;
  }

  if (data.mode === 'VIDEO_CALL' || data.mode === 'IN_PERSON') {
    details.push({ label: 'Method', value: visitModeLabel(data.mode) });
  }

  const offered = parseStoredWindows(
    Array.isArray(data.windows) ? data.windows : data.slots,
  );
  if (notificationType === 'VERIFICATION_VISIT_PROPOSED' && offered.length) {
    offered.forEach((window, index) => {
      const label = formatVisitWindow(window.startAt, window.endAt);
      if (label) details.push({ label: `Option ${index + 1}`, value: label });
    });
  }

  const suggested = parseStoredWindows(data.alternatives);
  suggested.forEach((window, index) => {
    const label = formatVisitWindow(window.startAt, window.endAt);
    if (label) details.push({ label: `Suggested ${index + 1}`, value: label });
  });

  const booked =
    formatVisitWindow(data.selectedSlot, data.selectedSlotEnd) ??
    formatVisitWindow(data.scheduledFor, data.scheduledUntil);
  if (booked) {
    details.push({ label: 'Appointment', value: booked });
  }

  const meetingUrl = safeHttpsUrl(data.meetingUrl);
  if (meetingUrl && brandFacing) {
    details.push({ label: 'Call link', value: meetingUrl, href: meetingUrl });
  }

  const note = text(data.note);
  if (note) {
    details.push({
      label: brandFacing ? 'Note from ARU' : 'Note from the brand',
      value: note,
    });
  }

  if (
    brandFacing &&
    [
      'VERIFICATION_VISIT_PROPOSED',
      'VERIFICATION_VISIT_CONFIRMED',
      'VERIFICATION_VISIT_RESCHEDULE_ACCEPTED',
      'VERIFICATION_VISIT_REMINDER',
    ].includes(notificationType)
  ) {
    details.push({
      label: 'How to prepare',
      value: data.mode === 'VIDEO_CALL' ? PREPARE_VIDEO : PREPARE_IN_PERSON,
    });
  }

  if (brandFacing && notificationType === 'VERIFICATION_VISIT_PROPOSED') {
    details.push({
      label: 'Your options',
      value:
        'Accept one of these times, suggest a different time, or decline verification.',
    });
  }

  return details;
}
