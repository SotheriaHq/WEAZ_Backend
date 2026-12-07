import { Transform } from 'class-transformer';

export const RequestBoolean = () =>
  Transform(({ obj, key }) => {
    const raw: unknown = obj[key];
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return raw;
  });

export const RequestDecimal = () =>
  Transform(({ obj, key }) => {
    const raw: unknown = obj[key];
    return typeof raw === 'string' && /^\d+(?:\.\d{1,2}0*)?$/.test(raw.trim())
      ? Number(raw.trim())
      : raw;
  });
