import { BadRequestException } from '@nestjs/common';

export interface VisitWindow {
  startAt: string;
  endAt: string | null;
}

export interface VisitWindowInput {
  startAt: string;
  endAt?: string | null;
}

export const MAX_OFFERED_WINDOWS = 6;
export const MIN_OFFERED_WINDOWS = 2;
export const MAX_BRAND_ALTERNATIVES = 3;
export const MAX_WINDOW_DURATION_MS = 8 * 60 * 60 * 1000;
export const VISIT_DISPLAY_TIME_ZONE = 'Africa/Lagos';
export const VISIT_DISPLAY_TIME_ZONE_LABEL = 'WAT';

const toInstant = (value: unknown): Date | null => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

export const parseStoredWindows = (value: unknown): VisitWindow[] => {
  if (!Array.isArray(value)) return [];
  const windows: VisitWindow[] = [];
  for (const entry of value) {
    if (typeof entry === 'string') {
      const start = toInstant(entry);
      if (start) windows.push({ startAt: start.toISOString(), endAt: null });
      continue;
    }
    if (entry && typeof entry === 'object') {
      const start = toInstant((entry as { startAt?: unknown }).startAt);
      if (!start) continue;
      const end = toInstant((entry as { endAt?: unknown }).endAt);
      windows.push({
        startAt: start.toISOString(),
        endAt: end && end > start ? end.toISOString() : null,
      });
    }
  }
  return windows.sort((a, b) => a.startAt.localeCompare(b.startAt));
};

export const upcomingWindows = (
  windows: VisitWindow[],
  now: Date = new Date(),
): VisitWindow[] =>
  windows.filter(
    (window) => new Date(window.startAt).getTime() > now.getTime(),
  );

export const sameInstant = (a: unknown, b: unknown): boolean => {
  const left = toInstant(a);
  const right = toInstant(b);
  return Boolean(left && right && left.getTime() === right.getTime());
};

export const findWindow = (
  windows: VisitWindow[],
  startAt: unknown,
): VisitWindow | undefined =>
  windows.find((window) => sameInstant(window.startAt, startAt));

export const normalizeWindowInput = (
  input: VisitWindowInput[],
  options: {
    requireEnd: boolean;
    min: number;
    max: number;
    now?: Date;
    subject: string;
  },
): VisitWindow[] => {
  const now = options.now ?? new Date();
  if (!Array.isArray(input)) {
    throw new BadRequestException(`Add ${options.subject}.`);
  }
  if (input.length > options.max) {
    throw new BadRequestException(
      `Offer at most ${options.max} ${options.subject}.`,
    );
  }

  const windows: VisitWindow[] = [];
  input.forEach((raw, index) => {
    const position = `Option ${index + 1}`;
    const start = toInstant(raw?.startAt);
    if (!start) {
      throw new BadRequestException(
        `${position}: choose a date and a start time.`,
      );
    }
    if (start.getTime() <= now.getTime()) {
      throw new BadRequestException(
        `${position}: that time has already passed. Choose a time in the future.`,
      );
    }
    const hasEnd =
      raw?.endAt !== undefined &&
      raw?.endAt !== null &&
      String(raw.endAt).trim() !== '';
    const end = hasEnd ? toInstant(raw.endAt) : null;
    if (hasEnd && !end) {
      throw new BadRequestException(`${position}: the end time is not valid.`);
    }
    if (options.requireEnd && !end) {
      throw new BadRequestException(
        `${position}: add an end time for the call.`,
      );
    }
    if (end && end.getTime() <= start.getTime()) {
      throw new BadRequestException(
        `${position}: the end time must be later than the start time.`,
      );
    }
    if (end && end.getTime() - start.getTime() > MAX_WINDOW_DURATION_MS) {
      throw new BadRequestException(
        `${position}: keep the start and end on the same day, within 8 hours.`,
      );
    }
    windows.push({
      startAt: start.toISOString(),
      endAt: end ? end.toISOString() : null,
    });
  });

  const sorted = windows.sort((a, b) => a.startAt.localeCompare(b.startAt));
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    if (previous.startAt === current.startAt) {
      throw new BadRequestException(
        `Two ${options.subject} start at the same time. Remove the duplicate.`,
      );
    }
    if (previous.endAt && previous.endAt > current.startAt) {
      throw new BadRequestException(
        `Two ${options.subject} overlap. Adjust the times so they do not overlap.`,
      );
    }
  }

  if (sorted.length < options.min) {
    throw new BadRequestException(
      options.min === 1
        ? `Add at least one of the ${options.subject}.`
        : `Offer at least ${options.min} ${options.subject} so the brand has a choice.`,
    );
  }
  return sorted;
};

const dayFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: VISIT_DISPLAY_TIME_ZONE,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: VISIT_DISPLAY_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export const formatVisitWindow = (
  startAt: unknown,
  endAt?: unknown,
): string | null => {
  const start = toInstant(startAt);
  if (!start) return null;
  const end = toInstant(endAt);
  const range =
    end && end > start
      ? `${timeFormatter.format(start)}–${timeFormatter.format(end)}`
      : timeFormatter.format(start);
  return `${dayFormatter.format(start)}, ${range} ${VISIT_DISPLAY_TIME_ZONE_LABEL}`;
};

export const visitModeLabel = (mode: unknown): string =>
  mode === 'VIDEO_CALL' ? 'Live video call' : 'In-person visit';
