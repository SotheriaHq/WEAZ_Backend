import { identityHistory, requestIdentityReverification } from './identity-review';
import { guardIdentityApproval } from './identity-approval';
import { projectDraft } from './identity-privacy';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { TelegramEventsService } from 'src/telegram-monitoring/telegram-events.service';
import { verificationDecision } from 'src/telegram-monitoring/business-events';
import {
  BrandVerificationStatus,
  NotificationType,
  VerificationAuthorityType,
  VerificationIdDocumentType,
  VerificationSignatureMethod,
  Prisma,
} from '@prisma/client';
import type { BrandVerificationAttempt } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { UploadService } from 'src/upload/upload.service';
import { FileType } from 'src/upload/upload.enums';
import { NotificationsService } from 'src/notifications/notifications.service';
import { EmailService } from 'src/email/email.service';
import * as emailTemplates from 'src/email/email.templates';
import {
  FinalizeVerificationUploadDto,
  PresignVerificationUploadDto,
  RequestVerificationInfoDto,
  ResubmitVerificationInfoDto,
  ReviewBrandVerificationDto,
  SaveVerificationDraftDto,
  SignVerificationLetterDto,
  SubmitBrandVerificationDto,
  VerificationNoteDto,
} from './dto/verification.dto';
import { randomUUID } from 'crypto';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'crypto';
import type { Request } from 'express';
import { ConfigService } from '@nestjs/config';
import { getBrandVerificationTruth } from './verification-truth.util';
import { PhysicalVerificationService } from './physical-verification.service';
import {
  canonicalUserProfileSelect,
  resolveNullableProfileField,
  resolveProfileImage,
  resolveRequiredProfileField,
} from 'src/common/user-profile-source.helper';
import { LEGACY_VERIFICATION_DRAFT_SECRETS } from 'src/common/config/production-env.validation';
import {
  isEmptyPhone,
  normalizePhoneToE164,
  PHONE_INVALID_MESSAGE,
} from 'src/common/utils/phone-number';

type RejectionReasonRecord = {
  code: string;
  label: string;
  category: string;
  customReason?: string;
};

const DEFAULT_REJECTION_REASONS = [
  {
    code: 'ID_BLURRY',
    label: 'ID document is blurry or unreadable',
    category: 'DOCUMENT_QUALITY',
    sortOrder: 1,
  },
  {
    code: 'ID_EXPIRED',
    label: 'ID document appears expired',
    category: 'IDENTITY',
    sortOrder: 2,
  },
  {
    code: 'ID_NAME_MISMATCH',
    label: 'Name on ID does not match submitted name',
    category: 'IDENTITY',
    sortOrder: 3,
  },
  {
    code: 'PHOTO_UNCLEAR',
    label: 'Owner photo does not meet requirements',
    category: 'DOCUMENT_QUALITY',
    sortOrder: 4,
  },
  {
    code: 'CAC_NUMBER_MISMATCH',
    label: 'CAC number does not match certificate',
    category: 'BUSINESS',
    sortOrder: 5,
  },
  {
    code: 'CAC_INVALID',
    label: 'CAC certificate is invalid or unverifiable',
    category: 'BUSINESS',
    sortOrder: 6,
  },
  {
    code: 'NIN_MISMATCH',
    label: 'NIN does not match other provided information',
    category: 'IDENTITY',
    sortOrder: 7,
  },
  {
    code: 'UNDERAGE',
    label: 'Applicant appears to be under 18 years old',
    category: 'IDENTITY',
    sortOrder: 8,
  },
  { code: 'CUSTOM', label: 'Other', category: 'OTHER', sortOrder: 99 },
];

const DEFAULT_LETTER_TEMPLATE = {
  version: 1,
  title: 'ARU Seller Verification Agreement',
  body: `LETTER OF CONFIRMATION\n\nI confirm that the information and documents submitted for store verification are accurate and belong to me or to the business I am authorized to represent. I understand that ARU may reject, suspend, or revoke verification if the submitted information is false, misleading, incomplete, or becomes stale. I consent to the processing of the submitted verification materials for trust, safety, fraud review, legal compliance, and audit purposes.`,
};

@Injectable()
export class BrandVerificationService {
  private readonly developmentDraftSecret = randomBytes(32).toString('hex');

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadService: UploadService,
    private readonly notifications: NotificationsService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
    private readonly physicalVerification: PhysicalVerificationService,
    @Optional() private readonly telegramEvents?: TelegramEventsService,
  ) {}

  private normalizePhoneNumber(value: unknown): string {
    if (isEmptyPhone(value)) return '';
    const e164 = normalizePhoneToE164(value);
    if (!e164) {
      throw new BadRequestException(PHONE_INVALID_MESSAGE);
    }
    return e164;
  }

  async presignUpload(ownerId: string, dto: PresignVerificationUploadDto) {
    const normalizedName = `${dto.documentType}-${dto.fileName}`;
    const presign = await this.uploadService.createPresignedUpload(
      ownerId,
      normalizedName,
      FileType.BRAND_VERIFICATION,
      dto.contentType,
    );

    return {
      fileId: presign.fileId,
      expectedKey: presign.key,
      uploadUrl: presign.url,
      uploadFields: presign.fields ?? null,
      method: presign.method,
      uploadHeaders: presign.uploadHeaders ?? null,
      expiresIn: presign.expiresIn,
    };
  }

  async finalizeUpload(ownerId: string, dto: FinalizeVerificationUploadDto) {
    const file = await this.uploadService.createFileRecordFromPresign(
      dto.fileId,
      ownerId,
      dto.key,
      dto.actualMimeType,
      dto.actualSize,
    );

    return {
      fileId: file.id,
      s3Key: file.s3Key,
      s3Url: file.s3Url,
      mimeType: file.mimeType,
      size: file.size,
    };
  }

  async getStatus(ownerId: string) {
    const brand = await this.getBrandByOwnerOrThrow(ownerId);
    const storeReadiness = await this.getStoreReadiness(brand.id);
    const [latestAttempt, attemptHistory] = await Promise.all([
      this.prisma.brandVerificationAttempt.findFirst({
        where: { brandId: brand.id },
        orderBy: [{ attemptNumber: 'desc' }],
        select: { id: true, attemptNumber: true, status: true, submittedAt: true, reviewedAt: true, cancelledAt: true, rejectionReasons: true, infoRequestedItems: true },
      }),
      this.prisma.brandVerificationAttempt.findMany({
        where: { brandId: brand.id },
        orderBy: [{ attemptNumber: 'desc' }],
        take: 5,
        select: {
          id: true,
          attemptNumber: true,
          status: true,
          submittedAt: true,
          reviewedAt: true,
          cancelledAt: true,
          rejectionReasons: true,
        },
      }),
    ]);
    const badgeState = this.getBadgeState(brand);

    return {
      brandId: brand.id,
      updatedAt: brand.updatedAt.toISOString(),
      verificationStatus: brand.verificationStatus,
      verificationSubmittedAt: brand.verificationSubmittedAt,
      verificationReviewedAt: brand.verificationReviewedAt,
      verificationReviewStartedAt: brand.verificationReviewStartedAt,
      verificationCancelledAt: brand.verificationCancelledAt,
      verificationAttemptNumber: brand.verificationAttemptNumber,
      verificationRejectionCount: brand.verificationRejectionCount,
      cooldownExpiresAt: brand.verificationCooldownExpiresAt,
      cooldownRemainingDays: this.getCooldownRemainingDays(
        brand.verificationCooldownExpiresAt,
      ),
      rejectionReasons: this.normalizeReasonList(
        (brand.verificationRejectionReasons as
          | RejectionReasonRecord[]
          | null) ?? [],
      ),
      infoRequestedAt: brand.verificationInfoRequestedAt,
      infoRequestedItems:
        (brand.verificationInfoRequestedItems as
          | Record<string, unknown>[]
          | null) ?? [],
      infoRequestMessage: brand.verificationInfoRequestMessage ?? null,
      badgeState,
      canSubmit: this.canSubmit(brand) && storeReadiness.isReady,
      // Surfaced so the wizard can block entry and name what is outstanding,
      // rather than letting the owner fill in the whole form and fail at submit.
      storeReadiness,
      nudgeOptOut: brand.verificationNudgeOptOut,
      attemptHistory: attemptHistory.map((attempt) => ({
        ...attempt,
        rejectionReasons: this.normalizeReasonList(
          (attempt.rejectionReasons as RejectionReasonRecord[] | null) ?? [],
        ),
      })),
      latestAttempt,
    };
  }

  async getDraft(ownerId: string) {
    const brand = await this.getBrandByOwnerOrThrow(ownerId);
    const savedDraft = this.decryptDraft(brand.verificationDraftData);
    if (savedDraft) {
      return {
        draftData: savedDraft,
        lastSavedAt: brand.verificationDraftUpdatedAt,
        source: 'DRAFT' as const,
      };
    }

    // `submit` nulls the draft once an attempt is filed, so EVERY path that
    // sends an owner back into the wizard — ADDITIONAL_INFO_REQUESTED above
    // all — handed them a completely blank form. To answer one question an
    // admin asked, the owner had to retype every legal detail and re-upload
    // every document, and the submit DTO requires all of them, so there was no
    // way to partially comply. Rehydrate from the last attempt instead: it
    // stores exactly the fields the wizard collects.
    const lastAttempt = await this.prisma.brandVerificationAttempt.findFirst({
      where: { brandId: brand.id },
      orderBy: [{ attemptNumber: 'desc' }],
    });
    if (!lastAttempt) {
      return { draftData: null, lastSavedAt: null, source: 'EMPTY' as const };
    }

    return {
      draftData: this.attemptToDraftData(lastAttempt),
      lastSavedAt: lastAttempt.submittedAt ?? lastAttempt.updatedAt,
      source: 'LAST_ATTEMPT' as const,
    };
  }

  /**
   * Narrows a stored date to the `YYYY-MM-DD` the wizard's `<input type="date">`
   * accepts. A full ISO string is rejected by the control and renders as an
   * EMPTY field — the value would be present in state but invisible on screen,
   * which is indistinguishable from the blank-form bug this rehydration fixes.
   *
   * Deliberately UTC: submit stores these from a `YYYY-MM-DD` string, which
   * parses to UTC midnight, so reading them back in local time would shift the
   * day backwards for any server west of Greenwich.
   */
  private toDateInputValue(value?: Date | null): string {
    if (!value) return '';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toISOString().slice(0, 10);
  }

  /**
   * Projects a filed attempt back onto the shape the wizard binds to. Field
   * names line up one-for-one except `letterOfConfirmationKey`, which the
   * client calls `letterKey`.
   */
  private attemptToDraftData(attempt: BrandVerificationAttempt) {
    const address =
      (attempt.businessAddress as Record<string, unknown> | null) ?? {};
    const addressPart = (key: string) => String(address[key] ?? '').trim();

    const draft: Record<string, unknown> = {
      ownerLegalFirstName: attempt.ownerLegalFirstName ?? '',
      ownerLegalLastName: attempt.ownerLegalLastName ?? '',
      ownerDateOfBirth: this.toDateInputValue(attempt.ownerDateOfBirth),
      ownerPhoneNumber: attempt.ownerPhoneNumber ?? '',
      ownerNin: attempt.ownerNin ?? '',
      cacNumber: attempt.cacNumber ?? '',
      businessAddress: {
        street: addressPart('street'),
        city: addressPart('city'),
        state: addressPart('state'),
        country: addressPart('country') || 'Nigeria',
      },
      idDocumentNumber: attempt.idDocumentNumber ?? '',
      idDocumentExpiryDate: this.toDateInputValue(attempt.idDocumentExpiryDate),
      authorityProofDescription: attempt.authorityProofDescription ?? '',
      ownerPhotoKey: attempt.ownerPhotoKey ?? '',
      idDocumentFrontKey: attempt.idDocumentFrontKey ?? '',
      idDocumentBackKey: attempt.idDocumentBackKey ?? '',
      cacCertificateKey: attempt.cacCertificateKey ?? '',
      authorityProofKey: attempt.authorityProofKey ?? '',
      letterKey: attempt.letterOfConfirmationKey ?? '',
      // Start the owner at step 1 so they walk the whole package and see what
      // the admin flagged in context, rather than landing mid-form.
      currentStep: null,
    };

    // Enum-backed selects are assigned only when set. The client merges with
    // `{ ...current, ...draft }`, so an explicit `undefined` here would erase
    // its own sane defaults ('PREFER_NOT_TO_SAY', 'NIN_SLIP', …) and leave the
    // dropdowns showing nothing.
    if (attempt.ownerGender) draft.ownerGender = attempt.ownerGender;
    if (attempt.idDocumentType) draft.idDocumentType = attempt.idDocumentType;
    if (attempt.legalEntityType)
      draft.legalEntityType = attempt.legalEntityType;
    if (attempt.authorityType) draft.authorityType = attempt.authorityType;

    return draft;
  }

  async saveDraft(ownerId: string, dto: SaveVerificationDraftDto) {
    const brand = await this.getBrandByOwnerOrThrow(ownerId);
    const draft = projectDraft(dto.draftData);
    const payload = JSON.stringify({
      ...draft,
      currentStep: dto.currentStep ?? null,
    });
    if (Buffer.byteLength(payload, 'utf8') > 50_000) {
      throw new BadRequestException('Verification draft is too large');
    }
    const resolvedOwnerPhoneNumber = this.normalizePhoneNumber(
      (dto.draftData as { ownerPhoneNumber?: unknown }).ownerPhoneNumber,
    );

    await this.prisma.brand.update({
      where: { id: brand.id },
      data: {
        verificationDraftData: this.encryptDraft({
          ...draft,
          currentStep: dto.currentStep ?? null,
        }),
        verificationDraftUpdatedAt: new Date(),
      },
    });
    if (resolvedOwnerPhoneNumber) {
      await this.prisma.userProfile.updateMany({
        where: { userId: brand.ownerId },
        data: { phoneNumber: resolvedOwnerPhoneNumber },
      });
    }

    return { ok: true, lastSavedAt: new Date().toISOString() };
  }

  async getLetter(ownerId: string) {
    const brand = await this.getBrandByOwnerOrThrow(ownerId);
    const template = await this.getLetterTemplate();
    return {
      version: template.version,
      title: template.title,
      body: template.body,
      brandName: brand.name,
      ownerName: brand.ownerName,
    };
  }

  async signLetter(
    ownerId: string,
    dto: SignVerificationLetterDto,
    req?: Request,
  ) {
    const brand = await this.getBrandByOwnerOrThrow(ownerId);
    const template = await this.getLetterTemplate();
    if (dto.letterVersion !== template.version) {
      throw new BadRequestException('Letter version mismatch');
    }

    const signedAt = new Date();
    const signatureLabel =
      dto.signatureMethod === VerificationSignatureMethod.TYPED
        ? dto.typedSignatureText?.trim() || brand.ownerName
        : '[drawn signature captured]';
    const pdf = this.buildSimplePdf([
      template.title,
      '',
      `Brand: ${brand.name}`,
      `Owner: ${brand.ownerName}`,
      '',
      ...template.body.split('\n').slice(0, 18),
      '',
      `Signature method: ${dto.signatureMethod}`,
      `Signature: ${signatureLabel}`,
      `Signature image bytes: ${dto.signatureImage.length}`,
      `Signed at: ${signedAt.toISOString()}`,
      `IP: ${this.extractIp(req) ?? 'unknown'}`,
    ]);
    const hash = createHash('sha256').update(pdf).digest('hex');
    const upload = await this.uploadService.uploadBufferDirect(
      ownerId,
      `verification-letter-v${template.version}.pdf`,
      pdf,
      'application/pdf',
      FileType.BRAND_VERIFICATION,
    );

    await this.prisma.brand.update({
      where: { id: brand.id },
      data: {
        verificationLetterKey: upload.s3Key,
        verificationLetterHash: hash,
        verificationLetterVersion: template.version,
        // Previously discarded: `signedAt` only reached the PDF body and
        // `signatureMethod` nowhere at all, so the attempt row (and therefore
        // admin review) reported both as "Not recorded".
        verificationLetterSignedAt: signedAt,
        verificationLetterSignatureMethod: dto.signatureMethod,
      },
    });

    return {
      letterKey: upload.s3Key,
      letterHash: hash,
      letterVersion: template.version,
      signedAt: signedAt.toISOString(),
    };
  }

  async submit(ownerId: string, dto: SubmitBrandVerificationDto) {
    const brand = await this.getBrandByOwnerOrThrow(ownerId);
    const ownerUserId = brand.ownerId;
    this.assertCanSubmit(brand);

    // Hard gate: an approved verification is worthless while the store is
    // unpublished, because the badge also requires `isStoreOpen`. Refuse with
    // the exact outstanding steps so the client can point the owner straight at
    // what is left instead of failing vaguely.
    const readiness = await this.getStoreReadiness(brand.id);
    if (!readiness.isReady) {
      throw new BadRequestException({
        message:
          'Finish setting up your store before applying for verification.',
        code: 'STORE_SETUP_INCOMPLETE',
        pending: readiness.pending,
      });
    }

    await this.ensureNinNotApprovedElsewhere(dto.ownerNin, brand.id);
    const resolvedOwnerPhoneNumber =
      this.normalizePhoneNumber(dto.ownerPhoneNumber) ||
      this.normalizePhoneNumber(
        resolveNullableProfileField(brand.owner, 'phoneNumber'),
      );
    const companyLocation = `${dto.businessAddress.street}, ${dto.businessAddress.city}, ${dto.businessAddress.state}, ${dto.businessAddress.country}`;

    if (!resolvedOwnerPhoneNumber) {
      throw new BadRequestException('Owner phone number is required');
    }

    const attemptNumber = (brand.verificationAttemptNumber ?? 0) + 1;
    const now = new Date();
    const rejectionReasons: RejectionReasonRecord[] = [];
    await this.prisma.$transaction(async (tx) => {
      const current = await this.lockVerificationBrand(tx, brand);
      this.assertCanSubmit({ ...brand, ...current });
      const evidenceManifest = await this.buildEvidenceManifest(
        tx,
        ownerUserId,
        this.verificationDocumentKeys(dto),
      );
      await tx.brandVerificationAttempt.create({
        data: {
          id: randomUUID(),
          brandId: brand.id,
          attemptNumber,
          status: BrandVerificationStatus.PENDING,
          submittedAt: now,
          ownerLegalFirstName: dto.ownerLegalFirstName,
          ownerLegalLastName: dto.ownerLegalLastName,
          ownerDateOfBirth: new Date(dto.ownerDateOfBirth),
          ownerGender: dto.ownerGender,
          ownerPhoneNumber: resolvedOwnerPhoneNumber,
          ownerNin: dto.ownerNin,
          cacNumber: dto.cacNumber,
          businessAddress: dto.businessAddress as any,
          idDocumentType: dto.idDocumentType,
          idDocumentNumber: dto.idDocumentNumber,
          idDocumentExpiryDate: dto.idDocumentExpiryDate
            ? new Date(dto.idDocumentExpiryDate)
            : null,
          legalEntityType: dto.legalEntityType,
          authorityType: dto.authorityType,
          authorityProofKey: dto.authorityProofKey ?? null,
          authorityProofDescription: dto.authorityProofDescription ?? null,
          ownerPhotoKey: dto.ownerPhotoKey,
          idDocumentFrontKey: dto.idDocumentFrontKey,
          idDocumentBackKey: dto.idDocumentBackKey ?? null,
          cacCertificateKey: dto.cacCertificateKey,
          letterOfConfirmationKey: dto.letterKey,
          letterHash: brand.verificationLetterHash ?? null,
          letterVersion: brand.verificationLetterVersion ?? null,
          letterSignedAt: brand.verificationLetterSignedAt ?? null,
          signatureMethod: brand.verificationLetterSignatureMethod ?? null,
          rejectionReasons: rejectionReasons as any,
          evidenceManifest: evidenceManifest as any,
        },
      });

      await tx.brand.update({
        where: { id: brand.id },
        data: {
          verificationStatus: BrandVerificationStatus.PENDING,
          verificationSubmittedAt: now,
          verificationReviewedAt: null,
          verificationReviewedById: null,
          verificationReviewStartedAt: null,
          verificationCancelledAt: null,
          verificationRejectionReason: null,
          verificationRejectionReasons: rejectionReasons as any,
          verificationAttemptNumber: attemptNumber,
          verificationInfoRequestedAt: null,
          verificationInfoRequestedItems: null,
          verificationInfoRequestMessage: null,
          verificationPhoto1Key: dto.ownerPhotoKey,
          verificationPhoto2Key:
            dto.idDocumentBackKey ?? dto.idDocumentFrontKey,
          verificationNinKey: dto.idDocumentFrontKey,
          verificationCacKey: dto.cacCertificateKey,
          verificationAddress: companyLocation,
          cacNumber: dto.cacNumber,
          ceoNin: dto.ownerNin,
          ceoFirstName: dto.ownerLegalFirstName,
          ceoLastName: dto.ownerLegalLastName,
          companyLocation,
          country: dto.businessAddress.country,
          state: dto.businessAddress.state,
          city: dto.businessAddress.city,
          verificationDraftData: null,
          verificationDraftUpdatedAt: null,
        },
      });

      await tx.userProfile.updateMany({
        where: { userId: ownerUserId },
        data: { phoneNumber: resolvedOwnerPhoneNumber },
      });
    });

    await this.notifications.create(
      ownerUserId,
      NotificationType.VERIFICATION_SUBMITTED,
      {
        payload: {
          brandId: brand.id,
          attemptNumber,
          submittedAt: now.toISOString(),
          targetUrl: '/studio/verification',
        },
      },
    );

    const appName = this.emailService.getAppName();
    const mail = emailTemplates.verificationSubmittedEmail(brand.name, appName);
    void this.emailService
      .send(brand.email, mail.subject, mail.html, mail.text)
      .catch(() => undefined);

    return {
      verificationStatus: BrandVerificationStatus.PENDING,
      submittedAt: now.toISOString(),
      attemptNumber,
      message:
        'Verification submitted successfully. Review takes 2–5 business days.',
    };
  }

  async cancel(ownerId: string, expectedUpdatedAt?: string) {
    const brand = await this.getBrandByOwnerOrThrow(ownerId);
    const isActiveVerification =
      brand.verificationStatus === BrandVerificationStatus.PENDING ||
      brand.verificationStatus === BrandVerificationStatus.IN_REVIEW ||
      brand.verificationStatus ===
        BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED;
    if (!isActiveVerification) {
      throw new BadRequestException('Verification request is not active');
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const result = await tx.brand.updateMany({
        where: {
          id: brand.id,
          verificationStatus: {
            in: [
              BrandVerificationStatus.PENDING,
              BrandVerificationStatus.IN_REVIEW,
              BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
            ],
          },
          ...(expectedUpdatedAt
            ? { updatedAt: new Date(expectedUpdatedAt) }
            : {}),
        },
        data: {
          verificationStatus: BrandVerificationStatus.CANCELLED,
          verificationCancelledAt: now,
          verificationCancellationCount: { increment: 1 },
          verificationReviewStartedAt: null,
        },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Verification state changed before cancellation could be completed',
        );
      }

      await tx.brandVerificationAttempt.updateMany({
        where: {
          brandId: brand.id,
          attemptNumber: brand.verificationAttemptNumber,
        },
        data: {
          status: BrandVerificationStatus.CANCELLED,
          cancelledAt: now,
        },
      });
    });

    await this.notifications.create(
      ownerId,
      NotificationType.VERIFICATION_CANCELLED,
      {
        payload: {
          brandId: brand.id,
          cancelledAt: now.toISOString(),
          targetUrl: '/studio/verification',
        },
      },
    );

    if (brand.verificationReviewedById) {
      await this.notifications.create(
        brand.verificationReviewedById,
        NotificationType.VERIFICATION_CANCELLED_ADMIN,
        {
          actorId: ownerId,
          payload: {
            brandId: brand.id,
            brandName: brand.name,
            cancelledAt: now.toISOString(),
            targetUrl: `/admin/brands/${brand.id}/verification-review`,
          },
        },
      );
    }

    return {
      verificationStatus: BrandVerificationStatus.CANCELLED,
      cancelledAt: now.toISOString(),
    };
  }

  async resubmitInfo(
    ownerId: string,
    dto: ResubmitVerificationInfoDto,
    actorId?: string,
  ) {
    const brand = await this.getBrandByOwnerOrThrow(ownerId);
    if (
      brand.verificationStatus !==
      BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED
    ) {
      throw new BadRequestException(
        'Verification is not awaiting additional information',
      );
    }
    const now = new Date();
    const patch: Record<string, unknown> = {};
    const resolvedOwnerPhoneNumber = this.normalizePhoneNumber(
      dto.ownerPhoneNumber,
    );
    const companyLocation = dto.businessAddress
      ? `${dto.businessAddress.street}, ${dto.businessAddress.city}, ${dto.businessAddress.state}, ${dto.businessAddress.country}`
      : null;
    const brandIdentityData: Record<string, unknown> = {
      ...(dto.cacNumber !== undefined ? { cacNumber: dto.cacNumber } : {}),
      ...(dto.ownerNin !== undefined ? { ceoNin: dto.ownerNin } : {}),
      ...(dto.ownerLegalFirstName !== undefined
        ? { ceoFirstName: dto.ownerLegalFirstName }
        : {}),
      ...(dto.ownerLegalLastName !== undefined
        ? { ceoLastName: dto.ownerLegalLastName }
        : {}),
      ...(companyLocation
        ? {
            companyLocation,
            verificationAddress: companyLocation,
            country: dto.businessAddress?.country,
            state: dto.businessAddress?.state,
            city: dto.businessAddress?.city,
          }
        : {}),
    };
    const profileIdentityData: Record<string, unknown> = {
      ...(resolvedOwnerPhoneNumber
        ? { phoneNumber: resolvedOwnerPhoneNumber }
        : {}),
    };

    for (const [key, value] of Object.entries(dto)) {
      if (value === undefined) continue;

      // The attempt column is `letterOfConfirmationKey`; the client field is
      // `letterKey`, and the wizard sends it on EVERY submission. Passing the
      // client name straight into `brandVerificationAttempt.update` made Prisma
      // reject the whole call with `Unknown argument 'letterKey'`, so answering
      // an admin's request for more information always failed. `submit` maps
      // this name by hand, which is why the first-time path worked and only the
      // correction path was broken.
      if (key === 'letterKey') {
        patch.letterOfConfirmationKey = value;
        continue;
      }

      // Store the same E.164 form the brand and profile records get, so the
      // attempt an admin reviews does not disagree with the account.
      if (key === 'ownerPhoneNumber') {
        patch.ownerPhoneNumber = resolvedOwnerPhoneNumber ?? value;
        continue;
      }

      patch[key] =
        key.endsWith('DateOfBirth') || key.endsWith('ExpiryDate')
          ? new Date(String(value))
          : value;
    }

    // A resubmission is a NEW attempt, not an edit of the old one.
    //
    // This used to `update` the same row in place, so `attemptNumber` never
    // moved and the admin queue kept reporting "1st submission" for a brand
    // that had already answered a change request. Worse, the update wiped
    // `infoRequestedItems`/`infoRequestMessage` off the only row that held
    // them — so the moment a brand responded, the record of what had been asked
    // for was destroyed and there was nothing left to audit.
    //
    // Appending a row fixes both: the counter advances naturally, and every
    // submission keeps its own snapshot of what was filed and what had been
    // requested at the time.
    await this.prisma.$transaction(async (tx) => {
      await this.lockVerificationBrand(tx, brand);
      const latestAttempt = await tx.brandVerificationAttempt.findFirst({
        where: { brandId: brand.id },
        orderBy: [{ attemptNumber: 'desc' }],
      });
      if (!latestAttempt)
        throw new NotFoundException('Verification attempt not found');
      const nextAttemptNumber = latestAttempt.attemptNumber + 1;
      const {
        id: _previousId,
        createdAt: _previousCreatedAt,
        updatedAt: _previousUpdatedAt,
        ...carriedForward
      } = latestAttempt;
      const merged = { ...carriedForward, ...patch };
      const evidenceManifest = await this.buildEvidenceManifest(
        tx,
        brand.ownerId,
        this.verificationDocumentKeys({
          ...merged,
          letterKey: merged.letterOfConfirmationKey,
        } as Parameters<
          BrandVerificationService['verificationDocumentKeys']
        >[0]),
        latestAttempt.evidenceManifest,
      );
      await tx.brandVerificationAttempt.create({
        data: {
          ...carriedForward,
          ...patch,
          evidenceManifest: evidenceManifest as any,
          id: randomUUID(),
          attemptNumber: nextAttemptNumber,
          status: BrandVerificationStatus.IN_REVIEW,
          submittedAt: now,
          reviewStartedAt: now,
          reviewedAt: null,
          // Stays with the reviewer who asked, so the work does not fall back
          // into the unassigned pool the moment the brand cooperates.
          reviewedById: latestAttempt.reviewedById,
          // The request is answered as of THIS attempt; the previous row keeps
          // its copy of what was asked, which is what the history reads.
          infoRequestedItems: null,
          infoRequestMessage: null,
        },
      });

      await tx.brand.update({
        where: { id: brand.id },
        data: {
          verificationStatus: BrandVerificationStatus.IN_REVIEW,
          verificationReviewStartedAt: now,
          verificationAttemptNumber: nextAttemptNumber,
          verificationInfoRequestedAt: null,
          verificationInfoRequestedItems: null,
          verificationInfoRequestMessage: null,
          verificationInfoRespondedAt: now,
          ...brandIdentityData,
        },
      });

      if (Object.keys(profileIdentityData).length > 0) {
        await tx.userProfile.updateMany({
          where: { userId: brand.ownerId },
          data: profileIdentityData,
        });
      }
    });

    if (brand.verificationReviewedById) {
      await this.notifications.create(
        brand.verificationReviewedById,
        NotificationType.VERIFICATION_INFO_RESUBMITTED,
        {
          actorId: actorId ?? brand.ownerId,
          payload: {
            brandId: brand.id,
            brandName: brand.name,
            targetUrl: `/admin/brands/${brand.id}/verification-review`,
          },
        },
      );
    }

    return {
      verificationStatus: BrandVerificationStatus.IN_REVIEW,
      message:
        'Corrections submitted. Your application has been returned to the assigned reviewer.',
    };
  }

  async getQueue(params: {
    cursor?: string;
    limit?: number;
    search?: string;
    status?: string;
  }) {
    const take = Math.min(params.limit ?? 30, 100);
    const statuses = params.status
      ? params.status
          .split(',')
          .map((value) => value.trim() as BrandVerificationStatus)
      : [
          BrandVerificationStatus.PENDING,
          BrandVerificationStatus.IN_REVIEW,
          BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
        ];

    const items = await this.prisma.brand.findMany({
      where: {
        verificationStatus: { in: statuses },
        ...(params.search
          ? {
              OR: [
                { name: { contains: params.search, mode: 'insensitive' } },
                {
                  owner: {
                    email: { contains: params.search, mode: 'insensitive' },
                  },
                },
                {
                  owner: {
                    userProfile: {
                      is: {
                        firstName: {
                          contains: params.search,
                          mode: 'insensitive',
                        },
                      },
                    },
                  },
                },
                {
                  owner: {
                    userProfile: {
                      is: {
                        lastName: {
                          contains: params.search,
                          mode: 'insensitive',
                        },
                      },
                    },
                  },
                },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        name: true,
        verificationStatus: true,
        updatedAt: true,
        verificationSubmittedAt: true,
        verificationAttemptNumber: true,
        verificationReviewedById: true,
        // Lets the queue flag "this brand answered YOUR request" instead of
        // dropping the row back into the undifferentiated IN_REVIEW pile.
        verificationInfoRequestedAt: true,
        verificationInfoRespondedAt: true,
        owner: {
          select: {
            id: true,
            email: true,
            status: true,
            userProfile: { select: canonicalUserProfileSelect },
          },
        },
      },
      orderBy: { verificationSubmittedAt: 'asc' },
      take: take + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
    });

    const hasMore = items.length > take;
    const results = hasMore ? items.slice(0, take) : items;
    return {
      items: results.map((item) => ({
        ...item,
        owner: this.mapOwnerDisplay(item.owner),
        // Derived once here so every client (and any future one) draws the same
        // conclusion. True == the brand has replied to an info request and
        // nobody has acted on the reply yet.
        hasUnreviewedInfoResponse:
          Boolean(item.verificationInfoRespondedAt) &&
          item.verificationStatus === BrandVerificationStatus.IN_REVIEW,
      })),
      nextCursor: hasMore ? results[results.length - 1]?.id : undefined,
      totalPending: await this.prisma.brand.count({
        where: { verificationStatus: BrandVerificationStatus.PENDING },
      }),
    };
  }

  async getDetails(brandId: string, adminId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: {
        id: true, name: true, updatedAt: true, isStoreOpen: true,
        verificationStatus: true, verificationSubmittedAt: true, verificationReviewedAt: true,
        verificationReviewedById: true, verificationAttemptNumber: true,
        owner: { select: { id: true, email: true, status: true, deactivatedAt: true,
          userProfile: { select: { firstName: true, lastName: true } } } },
        verificationAttempts: { orderBy: { attemptNumber: 'desc' }, take: 1 },
        verificationInfoRequestedItems: true, verificationInfoRequestMessage: true,
        verificationNotes: { orderBy: { createdAt: 'desc' }, take: 20,
          select: { id: true, adminId: true, text: true, createdAt: true } },
      },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    const assigned = Boolean(adminId && brand.verificationReviewedById === adminId);
    const attempt = assigned ? brand.verificationAttempts[0] : null;
    return {
      id: brand.id, name: brand.name, updatedAt: brand.updatedAt,
      verificationStatus: brand.verificationStatus, verificationSubmittedAt: brand.verificationSubmittedAt,
      verificationReviewedAt: brand.verificationReviewedAt, verificationReviewedById: brand.verificationReviewedById,
      verificationAttemptNumber: brand.verificationAttemptNumber,
      verificationInfoRequestedItems: assigned ? brand.verificationInfoRequestedItems : null,
      verificationInfoRequestMessage: assigned ? brand.verificationInfoRequestMessage : null,
      verificationNotes: assigned ? brand.verificationNotes : [],
      owner: { id: brand.owner.id, email: brand.owner.email, firstName: brand.owner.userProfile?.firstName,
        lastName: brand.owner.userProfile?.lastName },
      badgeState: this.getBadgeState(brand),
      maskedOwnerNin: attempt?.ownerNin ? this.maskValue(attempt.ownerNin) : null,
      documents: attempt ? await this.buildReviewerDocuments(attempt) : [],
      latestAttempt: attempt ? {
        id: attempt.id, ownerLegalFirstName: attempt.ownerLegalFirstName, ownerLegalLastName: attempt.ownerLegalLastName,
        ownerDateOfBirth: attempt.ownerDateOfBirth, ownerPhoneNumber: this.maskValue(attempt.ownerPhoneNumber ?? ''),
        businessAddress: attempt.businessAddress, cacNumber: this.maskValue(attempt.cacNumber ?? ''),
        legalEntityType: attempt.legalEntityType, authorityType: attempt.authorityType, idDocumentType: attempt.idDocumentType,
        signatureMethod: attempt.signatureMethod, letterVersion: attempt.letterVersion, letterSignedAt: attempt.letterSignedAt,
        evidenceManifest: attempt.evidenceManifest,
      } : null,
    };
  }

  identityHistory(brandId:string,reviewer:string) {
    return identityHistory(this.prisma,brandId,reviewer);
  }

  requestIdentityReverification(brandId:string,reviewer:string,id:string) {
    return requestIdentityReverification(this.prisma,brandId,reviewer,id);
  }

  async revealNin(brandId: string, adminId: string) {
    return this.prisma.$transaction(async tx => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT "_id" AS id FROM "Brand" WHERE "_id"=${brandId}::uuid
        AND "verificationReviewedById"=${adminId}::uuid AND "verificationStatus"='IN_REVIEW' FOR UPDATE`;
      if (!rows.length) throw new ForbiddenException('Assigned review required');
      const attempt = await tx.brandVerificationAttempt.findFirst({
        where: { brandId }, orderBy: { attemptNumber: 'desc' }, select: { id: true, ownerNin: true },
      });
      if (!attempt?.ownerNin) throw new NotFoundException('Identity evidence unavailable');
      await tx.$executeRaw`INSERT INTO "AdminAuditLog" ("_id","actorUserId",action,"targetType","targetId",metadata)
        VALUES (${randomUUID()}::uuid,${adminId}::uuid,'ADMIN_VERIFICATION_IDENTITY_REVEAL','Brand',${brandId},
        jsonb_build_object('attribute','nin','attemptId',${attempt.id}::text))`;
      return { nin: attempt.ownerNin, attemptId: attempt.id };
    });
  }

  async claim(
    brandId: string,
    adminId: string,
    req: Request,
    expectedUpdatedAt?: string,
  ) {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: {
        id: true,
        name: true,
        ownerId: true,
        verificationStatus: true,
        verificationAttemptNumber: true,
        updatedAt: true,
      },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    if (brand.verificationStatus !== BrandVerificationStatus.PENDING) {
      throw new ConflictException('Brand is not pending verification');
    }
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const result = await tx.brand.updateMany({
        where: {
          id: brandId,
          verificationStatus: BrandVerificationStatus.PENDING,
          ...(expectedUpdatedAt
            ? { updatedAt: new Date(expectedUpdatedAt) }
            : {}),
        },
        data: {
          verificationStatus: BrandVerificationStatus.IN_REVIEW,
          verificationReviewedById: adminId,
          verificationReviewStartedAt: now,
        },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Verification state changed before it could be claimed',
        );
      }
      await tx.brandVerificationAttempt.updateMany({
        where: { brandId, attemptNumber: brand.verificationAttemptNumber },
        data: {
          status: BrandVerificationStatus.IN_REVIEW,
          reviewedById: adminId,
          reviewStartedAt: now,
        },
      });
      await (tx as any).adminAuditLog.create({
        data: {
          id: randomUUID(),
          actorUserId: adminId,
          action: 'ADMIN_VERIFICATION_CLAIM',
          targetType: 'Brand',
          targetId: brandId,
          ipAddress: this.extractIp(req),
          userAgent: req.headers['user-agent'] ?? null,
          previousState: { verificationStatus: brand.verificationStatus },
          newState: { verificationStatus: BrandVerificationStatus.IN_REVIEW },
        },
      });
    });

    await this.notifications.create(
      brand.ownerId,
      NotificationType.VERIFICATION_IN_REVIEW,
      {
        actorId: adminId,
        payload: {
          brandId,
          reviewStartedAt: now.toISOString(),
          targetUrl: '/studio/verification',
        },
      },
    );

    const owner = await this.prisma.user.findUnique({
      where: { id: brand.ownerId },
      select: { email: true },
    });
    if (owner?.email) {
      const appName = this.emailService.getAppName();
      const mail = emailTemplates.verificationInReviewEmail(
        brand.name,
        appName,
      );
      void this.emailService
        .send(owner.email, mail.subject, mail.html, mail.text)
        .catch(() => undefined);
    }

    return {
      verificationStatus: BrandVerificationStatus.IN_REVIEW,
      assignedTo: adminId,
      reviewStartedAt: now.toISOString(),
    };
  }

  async release(
    brandId: string,
    adminId: string,
    req: Request,
    expectedUpdatedAt?: string,
  ) {
    const brand = await this.mustBeAssignedToAdmin(brandId, adminId, [
      BrandVerificationStatus.IN_REVIEW,
    ]);
    await this.prisma.$transaction(async (tx) => {
      const result = await tx.brand.updateMany({
        where: {
          id: brandId,
          verificationStatus: BrandVerificationStatus.IN_REVIEW,
          verificationReviewedById: adminId,
          ...(expectedUpdatedAt
            ? { updatedAt: new Date(expectedUpdatedAt) }
            : {}),
        },
        data: {
          verificationStatus: BrandVerificationStatus.PENDING,
          verificationReviewedById: null,
          verificationReviewStartedAt: null,
        },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Verification state changed before it could be released',
        );
      }
      await tx.brandVerificationAttempt.updateMany({
        where: { brandId, attemptNumber: brand.verificationAttemptNumber },
        data: {
          status: BrandVerificationStatus.PENDING,
          reviewedById: null,
          reviewStartedAt: null,
        },
      });
      await (tx as any).adminAuditLog.create({
        data: {
          id: randomUUID(),
          actorUserId: adminId,
          action: 'ADMIN_VERIFICATION_RELEASE',
          targetType: 'Brand',
          targetId: brandId,
          ipAddress: this.extractIp(req),
          userAgent: req.headers['user-agent'] ?? null,
          previousState: { verificationStatus: brand.verificationStatus },
          newState: { verificationStatus: BrandVerificationStatus.PENDING },
        },
      });
    });
    return { verificationStatus: BrandVerificationStatus.PENDING };
  }

  async requestInfo(
    brandId: string,
    adminId: string,
    dto: RequestVerificationInfoDto,
    req: Request,
  ) {
    const brand = await this.mustBeAssignedToAdmin(brandId, adminId, [
      BrandVerificationStatus.IN_REVIEW,
    ]);
    if (!dto.items?.length) {
      throw new BadRequestException('At least one item is required');
    }
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const result = await tx.brand.updateMany({
        where: {
          id: brandId,
          verificationStatus: BrandVerificationStatus.IN_REVIEW,
          verificationReviewedById: adminId,
          ...(dto.expectedUpdatedAt
            ? { updatedAt: new Date(dto.expectedUpdatedAt) }
            : {}),
        },
        data: {
          verificationStatus: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
          verificationInfoRequestedAt: now,
          verificationInfoRequestedItems: dto.items as any,
          verificationInfoRequestMessage: dto.generalMessage ?? null,
          // A new request supersedes the previous reply, so the queue marker
          // goes back to "waiting on the brand".
          verificationInfoRespondedAt: null,
        },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Verification state changed before the info request was saved',
        );
      }
      await tx.brandVerificationAttempt.updateMany({
        where: { brandId, attemptNumber: brand.verificationAttemptNumber },
        data: {
          status: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
          infoRequestedItems: dto.items as any,
          infoRequestMessage: dto.generalMessage ?? null,
        },
      });
      await (tx as any).adminAuditLog.create({
        data: {
          id: randomUUID(),
          actorUserId: adminId,
          action: 'ADMIN_VERIFICATION_REQUEST_INFO',
          targetType: 'Brand',
          targetId: brandId,
          ipAddress: this.extractIp(req),
          userAgent: req.headers['user-agent'] ?? null,
          previousState: { verificationStatus: brand.verificationStatus },
          newState: {
            verificationStatus:
              BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
            items: dto.items,
            // The admin's note was recorded ONLY on the brand/attempt columns,
            // which the next request overwrites and a resubmission clears — so
            // it never survived to be audited. This row is append-only.
            message: dto.generalMessage ?? null,
          },
        },
      });
    });

    await this.notifications.create(
      brand.ownerId,
      NotificationType.VERIFICATION_INFO_REQUESTED,
      {
        actorId: adminId,
        payload: {
          brandId,
          items: dto.items,
          message: dto.generalMessage ?? null,
          targetUrl: '/studio/verification',
        },
      },
    );

    const owner = await this.prisma.user.findUnique({
      where: { id: brand.ownerId },
      select: { email: true },
    });
    if (owner?.email) {
      const appName = this.emailService.getAppName();
      const mail = emailTemplates.verificationInfoRequestedEmail(
        brand.name,
        dto.items.map((item) => item.label),
        appName,
      );
      void this.emailService
        .send(owner.email, mail.subject, mail.html, mail.text)
        .catch(() => undefined);
    }

    return {
      verificationStatus: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
      requestedAt: now.toISOString(),
    };
  }

  async review(
    brandId: string,
    adminId: string,
    dto: ReviewBrandVerificationDto,
    req: Request,
  ) {
    const brand = await this.mustBeAssignedToAdmin(brandId, adminId, [
      BrandVerificationStatus.IN_REVIEW,
    ]);
    const now = new Date();
    const decision = dto.decision;
    const latestAttempt = await this.getLatestAttemptOrThrow(brandId);
    const owner = await this.prisma.user.findUnique({
      where: { id: brand.ownerId },
      select: { email: true, status: true },
    });

    if (decision === 'APPROVED' && owner?.status !== 'ACTIVE') {
      throw new ForbiddenException('Cannot approve a non-active owner account');
    }
    if (decision === 'APPROVED' && latestAttempt.ownerNin) {
      await this.ensureNinNotApprovedElsewhere(latestAttempt.ownerNin, brandId);
    }
    if (decision === 'REJECTED' && !dto.rejectionReasons?.length) {
      throw new BadRequestException(
        'At least one rejection reason is required',
      );
    }

    /*
      Approving the DOCUMENTS is not approving the brand.

      Documents prove a brand exists on paper. What remains is the visit: a
      person goes and looks at the workspace, the packaging and the branding.
      So a passed review moves the brand to PHYSICAL_PENDING and opens a visit
      record; `PhysicalVerificationService.decide` is what writes APPROVED,
      because that is the step that actually verifies anything.
    */
    const newStatus =
      decision === 'APPROVED'
        ? BrandVerificationStatus.PHYSICAL_PENDING
        : BrandVerificationStatus.REJECTED;
    const rejectionReasons = this.normalizeReasonList(
      dto.rejectionReasons ?? [],
    );
    const cooldownExpiresAt =
      decision === 'REJECTED'
        ? this.calculateCooldownExpiry(
            (brand.verificationRejectionCount ?? 0) + 1,
            now,
          )
        : null;

    await this.prisma.$transaction(async (tx) => {
      if (decision === 'APPROVED') await guardIdentityApproval(tx, brandId, latestAttempt.id);
      const result = await tx.brand.updateMany({
        where: {
          id: brandId,
          verificationStatus: BrandVerificationStatus.IN_REVIEW,
          verificationReviewedById: adminId,
          ...(dto.expectedUpdatedAt
            ? { updatedAt: new Date(dto.expectedUpdatedAt) }
            : {}),
        },
        data: {
          verificationStatus: newStatus,
          verificationReviewedAt: now,
          verificationReviewStartedAt: brand.verificationReviewStartedAt ?? now,
          // The reply has now been acted on, so the queue marker retires.
          verificationInfoRespondedAt: null,
          verificationRejectionReason:
            decision === 'REJECTED'
              ? rejectionReasons.map((reason) => reason.label).join('; ')
              : null,
          verificationRejectionReasons:
            decision === 'REJECTED' ? (rejectionReasons as any) : null,
          verificationRejectionCount:
            decision === 'REJECTED' ? { increment: 1 } : undefined,
          verificationCooldownExpiresAt: cooldownExpiresAt,
          verificationBrandNameAtApproval:
            decision === 'APPROVED'
              ? brand.name
              : brand.verificationBrandNameAtApproval,
        },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Verification state changed before the review decision was saved',
        );
      }

      await tx.brandVerificationAttempt.update({
        where: { id: latestAttempt.id },
        data: {
          status: newStatus,
          reviewedAt: now,
          reviewedById: adminId,
          rejectionReasons:
            decision === 'REJECTED' ? (rejectionReasons as any) : null,
        },
      });

      /*
        In the SAME transaction as the status change.

        A brand left in PHYSICAL_PENDING with no visit record has nothing to
        act on and appears in no queue — it would simply stop, invisibly. The
        two writes have to stand or fall together.
      */
      if (decision === 'APPROVED') {
        await this.physicalVerification.openForAttempt(tx, {
          brandId,
          attemptId: latestAttempt.id,
        });
      }

      await (tx as any).adminAuditLog.create({
        data: {
          id: randomUUID(),
          actorUserId: adminId,
          action: 'ADMIN_BRAND_VERIFY',
          targetType: 'Brand',
          targetId: brandId,
          ipAddress: this.extractIp(req),
          userAgent: req.headers['user-agent'] ?? null,
          previousState: { verificationStatus: brand.verificationStatus },
          newState: {
            verificationStatus: newStatus,
            rejectionReasons,
            cooldownExpiresAt: cooldownExpiresAt?.toISOString() ?? null,
          },
        },
      });
    });

    this.telegramEvents?.record(
      verificationDecision({
        stage: 'Document review',
        brandId,
        brandName: brand.name,
        ownerId: brand.ownerId,
        outcome: decision === 'APPROVED' ? 'PASSED' : 'REJECTED',
        nextStatus: newStatus,
        reasons:
          decision === 'REJECTED'
            ? rejectionReasons.map((reason) => reason.label).join('; ')
            : null,
        reviewerId: adminId,
        decidedAt: now,
        submittedAt: latestAttempt.submittedAt ?? latestAttempt.createdAt,
      }),
    );

    const appName = this.emailService.getAppName();
    if (decision === 'APPROVED') {
      /*
        "Documents accepted, one step to go" — not "you are verified".

        The approval email is deliberately NOT sent here any more: it announces
        a verified brand, and at this point nothing has been verified beyond
        the paperwork. It is sent when the visit passes.
      */
      await this.notifications.create(
        brand.ownerId,
        NotificationType.VERIFICATION_PHYSICAL_REQUIRED,
        {
          actorId: adminId,
          payload: {
            brandId,
            // The push greets the brand by name ("Aru <brand> 🎉").
            brandName: brand.name,
            // Free brands are told they may choose a live video call.
            videoCallAllowed:
              await this.physicalVerification.videoCallAllowed(brandId),
            documentsApprovedAt: now.toISOString(),
            targetUrl: '/studio/verification',
          },
        },
      );
      void appName;
    } else {
      await this.notifications.create(
        brand.ownerId,
        NotificationType.VERIFICATION_REJECTED,
        {
          actorId: adminId,
          payload: {
            brandId,
            rejectedAt: now.toISOString(),
            reasons: rejectionReasons,
            cooldownExpiresAt: cooldownExpiresAt?.toISOString() ?? null,
            targetUrl: '/studio/verification',
          },
        },
      );
      if (owner?.email) {
        const mail = emailTemplates.brandVerificationRejectedEmail(
          brand.name,
          rejectionReasons.map((reason) => reason.label).join('; '),
          appName,
        );
        void this.emailService
          .send(owner.email, mail.subject, mail.html, mail.text)
          .catch(() => undefined);
      }
    }

    return {
      verificationStatus: newStatus,
      reviewedAt: now.toISOString(),
      cooldownExpiresAt: cooldownExpiresAt?.toISOString() ?? null,
    };
  }

  async reassignToSelf(
    brandId: string,
    adminId: string,
    req: Request,
    expectedUpdatedAt?: string,
  ) {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: {
        id: true,
        verificationStatus: true,
        verificationReviewedById: true,
        verificationAttemptNumber: true,
        updatedAt: true,
      },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    const reassignableStatus =
      brand.verificationStatus === BrandVerificationStatus.IN_REVIEW ||
      brand.verificationStatus ===
        BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED;
    if (!reassignableStatus) {
      throw new BadRequestException('Verification is not assigned for review');
    }

    await this.prisma.$transaction(async (tx) => {
      const result = await tx.brand.updateMany({
        where: {
          id: brandId,
          verificationStatus: {
            in: [
              BrandVerificationStatus.IN_REVIEW,
              BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
            ],
          },
          ...(expectedUpdatedAt
            ? { updatedAt: new Date(expectedUpdatedAt) }
            : {}),
        },
        data: { verificationReviewedById: adminId },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Verification state changed before reassignment could be completed',
        );
      }
      await tx.brandVerificationAttempt.updateMany({
        where: { brandId, attemptNumber: brand.verificationAttemptNumber },
        data: { reviewedById: adminId },
      });
      await (tx as any).adminAuditLog.create({
        data: {
          id: randomUUID(),
          actorUserId: adminId,
          action: 'ADMIN_VERIFICATION_REASSIGN',
          targetType: 'Brand',
          targetId: brandId,
          ipAddress: this.extractIp(req),
          userAgent: req.headers['user-agent'] ?? null,
          previousState: {
            verificationReviewedById: brand.verificationReviewedById,
          },
          newState: { verificationReviewedById: adminId },
        },
      });
    });

    return {
      verificationStatus: brand.verificationStatus,
      assignedTo: adminId,
      reassignedAt: new Date().toISOString(),
    };
  }

  async addNote(
    brandId: string,
    adminId: string,
    dto: VerificationNoteDto,
    req: Request,
  ) {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { id: true },
    });
    if (!brand) throw new NotFoundException('Brand not found');

    const note = await this.prisma.$transaction(async (tx) => {
      const created = await tx.brandVerificationNote.create({
        data: {
          id: randomUUID(),
          brandId,
          adminId,
          text: dto.text.trim(),
        },
      });
      await (tx as any).adminAuditLog.create({
        data: {
          id: randomUUID(),
          actorUserId: adminId,
          action: 'ADMIN_VERIFICATION_NOTE_CREATE',
          targetType: 'Brand',
          targetId: brandId,
          ipAddress: this.extractIp(req),
          userAgent: req.headers['user-agent'] ?? null,
          metadata: { noteId: created.id },
        },
      });
      return created;
    });

    return note;
  }

  async getNotes(brandId: string, adminId: string) {
    return {
      notes: await this.prisma.brandVerificationNote.findMany({
        where: { brandId, brand: { verificationReviewedById: adminId } },
        select: { id: true, adminId: true, text: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }),
    };
  }

  /**
   * Chronological audit trail of the back-and-forth on one brand's
   * verification: every information request an admin sent, and every
   * submission the brand filed in response.
   *
   * Reviewers had no way to see this. `requestInfo` OVERWRITES
   * `infoRequestedItems`/`infoRequestMessage` on the brand and the attempt, and
   * a resubmission cleared them — so the live record only ever showed the most
   * recent open request, and showed nothing at all once the brand replied.
   *
   * Nothing was actually lost: `requestInfo` has always written an
   * `AdminAuditLog` row carrying `newState.items`, indexed on
   * `(targetType, targetId)`. The requests are read back from there, the
   * responses from the attempt rows (one per submission since resubmission
   * started appending), and the two are merged into a single timeline. No
   * separate history table is needed, and the trail is retroactive — requests
   * made before this endpoint existed still appear.
   */
  async getInfoRequestHistory(brandId: string, adminId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId }, select: { verificationReviewedById: true },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    if (!adminId || brand.verificationReviewedById !== adminId) return { events: [], totalInfoRequests: 0, totalSubmissions: 0 };

    const [requestLogs, attempts] = await Promise.all([
      (this.prisma as any).adminAuditLog.findMany({
        where: {
          targetType: 'Brand',
          targetId: brandId,
          action: 'ADMIN_VERIFICATION_REQUEST_INFO',
        },
        orderBy: { createdAt: 'asc' },
      }) as Promise<
        Array<{
          id: string;
          actorUserId: string;
          createdAt: Date;
          newState: unknown;
        }>
      >,
      this.prisma.brandVerificationAttempt.findMany({
        where: { brandId },
        orderBy: [{ attemptNumber: 'asc' }],
        select: {
          id: true,
          attemptNumber: true,
          submittedAt: true,
          createdAt: true,
          status: true,
          infoRequestedItems: true,
          infoRequestMessage: true,
        },
      }),
    ]);

    const actorIds = Array.from(
      new Set(requestLogs.map((log) => log.actorUserId).filter(Boolean)),
    );
    const actors = actorIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: {
            id: true,
            username: true,
            email: true,
            userProfile: { select: { firstName: true, lastName: true } },
          },
        })
      : [];
    const actorById = new Map(actors.map((actor) => [actor.id, actor]));

    const requestEvents = requestLogs.map((log) => {
      const state = (log.newState ?? {}) as Record<string, unknown>;
      const actor = actorById.get(log.actorUserId);
      const fullName = [
        actor?.userProfile?.firstName,
        actor?.userProfile?.lastName,
      ]
        .filter(Boolean)
        .join(' ')
        .trim();
      return {
        id: log.id,
        kind: 'INFO_REQUESTED' as const,
        at: log.createdAt,
        items: Array.isArray(state.items) ? state.items : [],
        message: typeof state.message === 'string' ? state.message : null,
        actor: actor
          ? {
              id: actor.id,
              name: fullName || actor.username || actor.email,
            }
          : null,
      };
    });

    const submissionEvents = attempts.map((attempt) => ({
      id: attempt.id,
      kind: 'BRAND_SUBMITTED' as const,
      // Legacy rows predating the append-on-resubmit change can have a null
      // `submittedAt`; fall back so they still sort into the timeline.
      at: attempt.submittedAt ?? attempt.createdAt,
      attemptNumber: attempt.attemptNumber,
      status: attempt.status,
      // What this particular submission was answering, if anything.
      respondedToItems: Array.isArray(attempt.infoRequestedItems)
        ? attempt.infoRequestedItems
        : [],
      respondedToMessage: attempt.infoRequestMessage ?? null,
    }));

    const events = [...requestEvents, ...submissionEvents].sort(
      (a, b) => new Date(a.at).getTime() - new Date(b.at).getTime(),
    );

    return {
      events,
      totalInfoRequests: requestEvents.length,
      totalSubmissions: submissionEvents.length,
    };
  }

  async getRejectionReasons() {
    const reasons = await this.prisma.verificationRejectionReason.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
    });
    if (reasons.length > 0) {
      return { reasons };
    }
    return { reasons: DEFAULT_REJECTION_REASONS };
  }

  async setNudgeOptOut(ownerId: string, nudgeOptOut: boolean) {
    const brand = await this.getBrandByOwnerOrThrow(ownerId);
    const updated = await this.prisma.brand.update({
      where: { id: brand.id },
      data: { verificationNudgeOptOut: nudgeOptOut },
      select: {
        verificationNudgeOptOut: true,
        updatedAt: true,
      },
    });

    return {
      nudgeOptOut: updated.verificationNudgeOptOut,
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  private async getBrandByOwnerOrThrow(ownerId: string) {
    const brand = await this.prisma.brand.findFirst({
      where: {
        OR: [{ ownerId }, { id: ownerId }],
      },
      include: {
        owner: {
          select: {
            id: true,
            email: true,
            status: true,
            deactivatedAt: true,
            userProfile: { select: canonicalUserProfileSelect },
          },
        },
      },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    return {
      ...brand,
      email: brand.owner.email,
      ownerName:
        [
          resolveRequiredProfileField(brand.owner, 'firstName'),
          resolveRequiredProfileField(brand.owner, 'lastName'),
        ]
          .filter(Boolean)
          .join(' ')
          .trim() || brand.name,
    };
  }

  private mapOwnerDisplay(owner: { userProfile?: any; [key: string]: any }) {
    const { userProfile, ...rest } = owner;
    const profileImage = resolveProfileImage({ userProfile });
    return {
      ...rest,
      firstName: resolveRequiredProfileField({ userProfile }, 'firstName'),
      lastName: resolveRequiredProfileField({ userProfile }, 'lastName'),
      phoneNumber: resolveNullableProfileField({ userProfile }, 'phoneNumber'),
      profileImage: profileImage.url,
    };
  }

  /**
   * Which store-setup steps are still outstanding for this brand.
   *
   * Verification and store setup used to be entirely independent, which
   * produced a dead end nobody could see: a brand could verify with an
   * unpublished store, get APPROVED, and still show no verified badge — because
   * `getBrandVerificationTruth` also requires `isStoreOpen`, and
   * `Brand.isStoreOpen` defaults to false. The admin saw a successful approval,
   * the brand saw nothing change, and no screen anywhere named the reason.
   *
   * Gating submission on store readiness closes that loop: you cannot reach a
   * state where approval is meaningless. Each entry carries the exact route to
   * fix it so the client can link straight to the pending step.
   */
  async getStoreReadiness(brandId: string): Promise<{
    isReady: boolean;
    pending: Array<{ code: string; label: string; href: string }>;
  }> {
    const [brand, paymentAccount] = await Promise.all([
      this.prisma.brand.findUnique({
        where: { id: brandId },
        select: {
          name: true,
          description: true,
          tags: true,
          storePublishedAt: true,
          businessHoursConfiguredAt: true,
        },
      }),
      (this.prisma as any).storePaymentAccount?.findUnique?.({
        where: { brandId },
        select: { status: true },
      }) ?? Promise.resolve(null),
    ]);

    const pending: Array<{ code: string; label: string; href: string }> = [];
    if (!brand) {
      return { isReady: false, pending };
    }

    if (!brand.name?.trim()) {
      pending.push({
        code: 'name',
        label: 'Add your store name',
        href: '/studio/store/setup',
      });
    }
    if (!brand.description?.trim()) {
      pending.push({
        code: 'description',
        label: 'Write a store description',
        href: '/studio/store/setup',
      });
    }
    if (!brand.tags || brand.tags.length === 0) {
      pending.push({
        code: 'tags',
        label: 'Pick at least one store category',
        href: '/studio/store/setup',
      });
    }
    if (
      String((paymentAccount as { status?: string } | null)?.status || '')
        .trim()
        .toUpperCase() !== 'ACTIVE'
    ) {
      pending.push({
        code: 'paymentAccount',
        label: 'Add and verify your payout bank account',
        // These hrefs are rendered as real links by the verification banner, so
        // they must be routes that EXIST. `/studio/store/payments` and
        // `/studio/store/hours` were never registered in the web router and fell
        // through to the catch-all 404 — the "Fix →" affordance next to the
        // blocking step took the brand to a dead page.
        href: '/settings?tab=billing',
      });
    }
    if (!brand.businessHoursConfiguredAt) {
      pending.push({
        code: 'businessHours',
        label: 'Set your business hours',
        href: '/settings?tab=store-hours',
      });
    }
    if (!brand.storePublishedAt) {
      pending.push({
        code: 'publish',
        label: 'Publish your store',
        href: '/studio/store/setup',
      });
    }

    return { isReady: pending.length === 0, pending };
  }

  private assertCanSubmit(
    brand: Awaited<
      ReturnType<BrandVerificationService['getBrandByOwnerOrThrow']>
    >,
  ) {
    if (brand.owner.status !== 'ACTIVE' || brand.owner.deactivatedAt) {
      throw new ForbiddenException('Owner account is not active');
    }
    const hasActiveVerification =
      brand.verificationStatus === BrandVerificationStatus.PENDING ||
      brand.verificationStatus === BrandVerificationStatus.IN_REVIEW ||
      brand.verificationStatus ===
        BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED;
    if (hasActiveVerification) {
      throw new ConflictException(
        'You already have an active verification request',
      );
    }
    if (
      brand.verificationCooldownExpiresAt &&
      brand.verificationCooldownExpiresAt > new Date()
    ) {
      throw new ForbiddenException('Verification cooldown is active');
    }
  }

  private canSubmit(
    brand: Awaited<
      ReturnType<BrandVerificationService['getBrandByOwnerOrThrow']>
    >,
  ) {
    try {
      this.assertCanSubmit(brand);
      return true;
    } catch {
      return false;
    }
  }

  private verificationDocumentKeys(dto: {
    ownerPhotoKey?: string | null;
    idDocumentFrontKey?: string | null;
    cacCertificateKey?: string | null;
    letterKey?: string | null;
    authorityProofKey?: string | null;
    idDocumentBackKey?: string | null;
    authorityType?: VerificationAuthorityType | null;
    idDocumentType?: VerificationIdDocumentType | null;
  }) {
    if (!dto.authorityType || !dto.idDocumentType)
      throw new BadRequestException(
        'Choose the identity document and authority type before submitting.',
      );
    const requiredKeys = [
      dto.ownerPhotoKey,
      dto.idDocumentFrontKey,
      dto.cacCertificateKey,
      dto.letterKey,
    ];
    if (
      dto.authorityType === VerificationAuthorityType.AUTHORIZED_REPRESENTATIVE
    )
      requiredKeys.push(dto.authorityProofKey);
    if (this.requiresBackImage(dto.idDocumentType))
      requiredKeys.push(dto.idDocumentBackKey);
    if (requiredKeys.some((key) => typeof key !== 'string' || !key.trim()))
      throw new BadRequestException(
        'Upload every required verification document before submitting.',
      );
    return [...requiredKeys, dto.idDocumentBackKey, dto.authorityProofKey];
  }

  private async lockVerificationBrand(
    tx: Prisma.TransactionClient,
    expected: Awaited<
      ReturnType<BrandVerificationService['getBrandByOwnerOrThrow']>
    >,
  ) {
    await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id" = ${expected.id}::uuid FOR UPDATE`;
    const current = await tx.brand.findFirst({
      where: { id: expected.id },
      include: {
        owner: {
          select: {
            id: true,
            email: true,
            status: true,
            deactivatedAt: true,
            userProfile: { select: canonicalUserProfileSelect },
          },
        },
      },
    });
    if (
      !current ||
      current.ownerId !== expected.ownerId ||
      current.verificationStatus !== expected.verificationStatus ||
      current.verificationAttemptNumber !== expected.verificationAttemptNumber
    )
      throw new ConflictException(
        'Verification changed. Reload its current status before submitting.',
      );
    return current;
  }

  private async buildEvidenceManifest(
    tx: Prisma.TransactionClient,
    ownerId: string,
    keys: Array<string | null | undefined>,
    previousManifest?: Prisma.JsonValue,
  ) {
    const filteredKeys = [
      ...new Set(
        keys.filter(
          (value): value is string =>
            typeof value === 'string' && value.trim().length > 0,
        ),
      ),
    ];
    if (filteredKeys.length)
      await tx.$queryRaw(Prisma.sql`
      SELECT "_id" FROM "FileUpload" WHERE "s3Key" IN (${Prisma.join(filteredKeys)})
      ORDER BY "_id" FOR UPDATE
    `);
    const files = filteredKeys.length
      ? await tx.fileUpload.findMany({
          where: {
            s3Key: { in: filteredKeys },
            fileType: FileType.BRAND_VERIFICATION as any,
            processingStatus: { not: 'FAILED' },
            originalDeletedAt: null,
          },
        })
      : [];
    const byKey = new Map(files.map((file) => [file.s3Key, file]));
    const previous = Array.isArray(previousManifest) ? previousManifest : [];
    const rows = filteredKeys.map((key) => {
      const file = byKey.get(key);
      if (
        !file ||
        (file.userId !== ownerId &&
          !previous.some(
            (entry) =>
              entry &&
              typeof entry === 'object' &&
              !Array.isArray(entry) &&
              entry.fileId === file.id &&
              entry.s3Key === file.s3Key,
          ))
      )
        throw new BadRequestException(
          'Choose available verification documents uploaded by this brand owner.',
        );
      return file;
    });

    return rows.map((row) => ({
      fileId: row.id,
      s3Key: row.s3Key,
      mimeType: row.mimeType,
      size: row.size,
      sha256: row.sha256 ?? null,
      uploadedAt: row.createdAt,
      fileType: row.fileType,
    }));
  }

  private async getLatestAttemptOrThrow(brandId: string) {
    const attempt = await this.prisma.brandVerificationAttempt.findFirst({
      where: { brandId },
      orderBy: [{ attemptNumber: 'desc' }],
    });
    if (!attempt) throw new NotFoundException('Verification attempt not found');
    return attempt;
  }

  private async ensureNinNotApprovedElsewhere(
    ownerNin: string,
    brandId: string,
  ) {
    const conflict = await this.prisma.brandVerificationAttempt.findFirst({
      where: {
        ownerNin,
        status: BrandVerificationStatus.APPROVED,
        brandId: { not: brandId },
      },
      select: {
        id: true,
        brandId: true,
      },
    });

    if (conflict) {
      throw new ConflictException(
        'This NIN is already associated with a verified brand',
      );
    }
  }

  private async buildReviewerDocuments(
    attempt: Awaited<
      ReturnType<BrandVerificationService['getLatestAttemptOrThrow']>
    >,
  ) {
    const docConfig = [
      {
        key: 'ownerPhotoKey',
        label: 'Owner photo',
        s3Key: attempt.ownerPhotoKey,
      },
      {
        key: 'idDocumentFrontKey',
        label: 'ID front',
        s3Key: attempt.idDocumentFrontKey,
      },
      {
        key: 'idDocumentBackKey',
        label: 'ID back',
        s3Key: attempt.idDocumentBackKey,
      },
      {
        key: 'cacCertificateKey',
        label: 'CAC certificate',
        s3Key: attempt.cacCertificateKey,
      },
      {
        key: 'authorityProofKey',
        label: 'Authority proof',
        s3Key: attempt.authorityProofKey,
      },
      {
        key: 'letterOfConfirmationKey',
        label: 'Signed verification letter',
        s3Key: attempt.letterOfConfirmationKey,
      },
    ].filter((item) => Boolean(item.s3Key));

    const files = await this.prisma.fileUpload.findMany({
      where: {
        s3Key: { in: docConfig.map((item) => item.s3Key!) },
      },
      select: {
        s3Key: true,
        mimeType: true,
        size: true,
      },
    });
    const fileMap = new Map(files.map((file) => [file.s3Key, file]));

    const signedUrls =
      await this.uploadService.getVerificationReviewSignedUrlsByKey(
        docConfig.map((item) => item.s3Key!),
      );
    return Promise.all(
      docConfig.map(async (item) => {
        const meta = fileMap.get(item.s3Key!);
        // Verification evidence is private, so the PUBLIC signer denies it and
        // returns null for every document — which is why reviewers saw "No
        // reviewer preview is available" on all evidence, including the signed
        // letter. Sign through the verification-review path instead.
        const signedUrl = item.s3Key
          ? (signedUrls.get(item.s3Key) ?? null)
          : null;

        return {
          key: item.key,
          label: item.label,
          s3Key: item.s3Key,
          signedUrl,
          mimeType: meta?.mimeType ?? null,
          size: meta?.size ?? null,
        };
      }),
    );
  }

  private getBadgeState(
    brand:
      | Awaited<ReturnType<BrandVerificationService['getBrandByOwnerOrThrow']>>
      | {
          verificationStatus?: BrandVerificationStatus | null;
          isStoreOpen?: boolean | null;
          owner?: { status?: string | null; deactivatedAt?: Date | null };
        },
  ) {
    return getBrandVerificationTruth({
      verificationStatus: brand.verificationStatus,
      isStoreOpen: 'isStoreOpen' in brand ? brand.isStoreOpen : undefined,
      ownerStatus: brand.owner?.status ?? null,
      ownerDeactivatedAt: brand.owner?.deactivatedAt ?? null,
    });
  }

  private async mustBeAssignedToAdmin(
    brandId: string,
    adminId: string,
    allowedStatuses: BrandVerificationStatus[],
  ) {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: {
        id: true,
        name: true,
        ownerId: true,
        verificationStatus: true,
        verificationReviewedById: true,
        verificationReviewStartedAt: true,
        verificationAttemptNumber: true,
        verificationRejectionCount: true,
        verificationBrandNameAtApproval: true,
      },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    if (!allowedStatuses.includes(brand.verificationStatus)) {
      throw new BadRequestException(
        'Verification is not in a reviewable state',
      );
    }
    if (
      brand.verificationReviewedById &&
      brand.verificationReviewedById !== adminId
    ) {
      throw new ForbiddenException(
        'Verification is assigned to another reviewer',
      );
    }
    return brand;
  }

  private normalizeReasonList(
    reasons: Array<
      | RejectionReasonRecord
      | { code: string; label: string; customReason?: string }
    >,
  ) {
    return reasons.map((reason) => ({
      code: reason.code,
      label: reason.customReason?.trim()
        ? `${reason.label}: ${reason.customReason.trim()}`
        : reason.label,
      category: 'category' in reason ? reason.category : 'OTHER',
      customReason: reason.customReason?.trim() || undefined,
    }));
  }

  private calculateCooldownExpiry(rejectionCount: number, from: Date) {
    const days =
      rejectionCount <= 1
        ? 14
        : rejectionCount === 2
          ? 30
          : rejectionCount === 3
            ? 60
            : 90;
    return new Date(from.getTime() + days * 24 * 60 * 60 * 1000);
  }

  private getCooldownRemainingDays(expiresAt?: Date | null) {
    if (!expiresAt) return 0;
    const diff = expiresAt.getTime() - Date.now();
    if (diff <= 0) return 0;
    return Math.ceil(diff / (24 * 60 * 60 * 1000));
  }

  private requiresBackImage(documentType: VerificationIdDocumentType) {
    return (
      documentType === VerificationIdDocumentType.NIN_SLIP ||
      documentType === VerificationIdDocumentType.VOTERS_CARD ||
      documentType === VerificationIdDocumentType.DRIVERS_LICENSE ||
      documentType === VerificationIdDocumentType.NATIONAL_ID
    );
  }

  private extractIp(req?: Request) {
    return req?.ip || req?.socket?.remoteAddress || null;
  }

  private maskValue(value: string, visibleTail = 4) {
    if (!value) return value;
    if (value.length <= visibleTail) return "****";
    const tail = value.slice(-visibleTail);
    return `${'*'.repeat(Math.max(0, value.length - visibleTail))}${tail}`;
  }

  private getDraftKey() {
    const secret = this.configService
      .get<string>('VERIFICATION_DRAFT_SECRET')
      ?.trim();
    const isProduction =
      String(
        this.configService.get<string>('NODE_ENV') ??
          process.env.NODE_ENV ??
          '',
      )
        .trim()
        .toLowerCase() === 'production';

    if (isProduction && !secret) {
      throw new ServiceUnavailableException(
        'Verification draft encryption is not configured',
      );
    }

    if (
      isProduction &&
      secret &&
      LEGACY_VERIFICATION_DRAFT_SECRETS.includes(secret)
    ) {
      throw new ServiceUnavailableException(
        'Verification draft encryption secret is unsafe',
      );
    }

    return createHash('sha256')
      .update(secret || this.developmentDraftSecret)
      .digest();
  }

  private encryptDraft(value: Record<string, unknown>) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.getDraftKey(), iv);
    const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
  }

  private decryptDraft(value?: string | null) {
    if (!value) return null;
    try {
      const [ivText, tagText, encryptedText] = value.split('.');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.getDraftKey(),
        Buffer.from(ivText, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(tagText, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(encryptedText, 'base64')),
        decipher.final(),
      ]);
      return JSON.parse(decrypted.toString('utf8'));
    } catch {
      return null;
    }
  }

  private async getLetterTemplate() {
    const template = await this.prisma.verificationLetterTemplate.findFirst({
      where: { isActive: true },
      orderBy: { version: 'desc' },
    });
    return template ?? DEFAULT_LETTER_TEMPLATE;
  }

  private escapePdfText(value: string) {
    return value
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  }

  private buildSimplePdf(lines: string[]) {
    const contentLines = ['BT', '/F1 11 Tf', '50 760 Td'];
    for (const line of lines.slice(0, 40)) {
      contentLines.push(`(${this.escapePdfText(line)}) Tj`);
      contentLines.push('0 -16 Td');
    }
    contentLines.push('ET');
    const stream = contentLines.join('\n');
    const objects = [
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
      `4 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}\nendstream endobj`,
      '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    ];
    let offset = 0;
    const bodyParts = ['%PDF-1.4\n'];
    const offsets = [0];
    for (const object of objects) {
      offsets.push(offset + Buffer.byteLength(bodyParts.join(''), 'utf8'));
      bodyParts.push(`${object}\n`);
    }
    const body = bodyParts.join('');
    offset = Buffer.byteLength(body, 'utf8');
    const xref = ['xref', `0 ${objects.length + 1}`, '0000000000 65535 f '];
    for (let index = 1; index < offsets.length; index += 1) {
      xref.push(`${String(offsets[index]).padStart(10, '0')} 00000 n `);
    }
    const trailer = `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF`;
    return Buffer.from(`${body}${xref.join('\n')}\n${trailer}`, 'utf8');
  }
}
