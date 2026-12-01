import { BadRequestException, type PipeTransform } from '@nestjs/common';
import { createGlobalValidationPipes } from '../common/pipes/global-validation.pipe';
import { UpdateProfilePrivacyDto } from './dto/update-profile-privacy.dto';
import { UpdateSizeFitSettingsDto } from './dto/update-size-fit-settings.dto';
import { ShareSizeFitDto } from './dto/share-size-fit.dto';

// The production validation pipe (after input sanitization).
const pipe: PipeTransform = createGlobalValidationPipes({ warn: () => undefined, error: () => undefined })[1];

describe('privacy and sharing input', () => {
  it.each([
    { metatype: UpdateProfilePrivacyDto, key: 'showLocation' },
    { metatype: UpdateProfilePrivacyDto, key: 'showUsername' },
    { metatype: ShareSizeFitDto, key: 'canReshare' },
    { metatype: UpdateSizeFitSettingsDto, key: 'notifyOnShare' },
  ])('preserves explicit false for $key and rejects ambiguous flags', async ({ metatype, key }) => {
    const metadata = { type: 'body' as const, metatype };
    for (const value of [false, 'false', true, 'true']) {
      const result = await pipe.transform({ [key]: value }, metadata);
      expect(result[key]).toBe(value === true || value === 'true');
    }
    await expect(pipe.transform({ [key]: 'maybe' }, metadata)).rejects.toBeInstanceOf(BadRequestException);
  });
});
