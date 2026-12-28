import {
  CollectionStatus,
  ContentReviewReasonCode,
  ContentSubmissionStatus,
} from '@prisma/client';
import { ContentIntegrityService } from './content-integrity.service';
import { readLiveRevision } from './live-design-revision';

const DESIGN = '33333333-3333-4333-8333-333333333333';
const media = [
  { fileUploadId: 'f1', viewSlot: 'FRONT' },
  { fileUploadId: 'f2', viewSlot: 'BACK' },
  { fileUploadId: 'f3', viewSlot: 'LEFT' },
  { fileUploadId: 'f4', viewSlot: 'RIGHT' },
];
const live = {
  title: 'Midnight Plum',
  description: 'Approved words',
  type: 'WOMEN',
};
const revision = {
  title: 'Midnight Plum II',
  description: 'New words',
  type: 'WOMEN',
};

function harness() {
  let design: any = {
    id: DESIGN,
    ownerId: 'owner-1',
    status: CollectionStatus.PUBLISHED,
    visibility: 'PUBLIC',
    deletedAt: null,
    ...live,
  };
  const submissions: any[] = [];
  const prisma: any = {
    $transaction: jest.fn(async (work: any) => work(prisma)),
    $queryRaw: jest.fn(async () => [{ id: DESIGN }]),
    collection: {
      findUnique: jest.fn(async () => design),
      findUniqueOrThrow: jest.fn(async () => design),
      update: jest.fn(async ({ data }: any) => {
        design = { ...design, ...data };
        return design;
      }),
    },
    collectionMedia: {
      findMany: jest.fn(async () => media),
      count: jest.fn(async () => 4),
      updateMany: jest.fn(),
    },
    contentSubmission: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async ({ data }: any) => {
        submissions.push(data);
        return data;
      }),
      findUnique: jest.fn(async ({ where }: any) =>
        submissions.find((row) => row.id === where.id),
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const row = submissions.find((entry) => entry.id === where.id);
        Object.assign(row, data);
        return row;
      }),
    },
    adminAuditLog: { create: jest.fn() },
    brandTrustEvent: { create: jest.fn() },
    user: {
      findUnique: jest.fn(async () => ({
        username: 'liners',
        type: 'BRAND',
        brand: { name: 'The 02 Liners' },
        userProfile: null,
      })),
    },
  };
  const notifications: any = { stageContentReviewEvents: jest.fn() };
  const service = new ContentIntegrityService(prisma, notifications);
  jest
    .spyOn(service as any, 'assertCollectionHasPublishableMedia')
    .mockResolvedValue(undefined);
  jest
    .spyOn(service as any, 'recordBrandTrustEvent')
    .mockResolvedValue(undefined);
  jest
    .spyOn(service, 'getSubmission')
    .mockImplementation(async (id: string) =>
      submissions.find((row) => row.id === id),
    );
  return { service, prisma, submissions, design: () => design };
}

async function stage(h: ReturnType<typeof harness>) {
  return h.service.stageLiveDesignRevision(
    h.prisma,
    { collectionId: DESIGN, brandId: 'brand-1', submittedById: 'owner-1' },
    revision,
  );
}

describe('a pre-review brand editing a live design', () => {
  it('stages the edit for review and leaves the live design untouched', async () => {
    const h = harness();
    const submission = await stage(h);

    expect(submission).toMatchObject({
      legacyCollectionId: DESIGN,
      status: ContentSubmissionStatus.IN_REVIEW,
      previousStatus: CollectionStatus.PUBLISHED,
      targetStatus: CollectionStatus.PUBLISHED,
      changeSummary: ['Title edited', 'Description edited'],
    });
    expect(readLiveRevision(submission.contentSnapshot)).toEqual(revision);
    expect(h.prisma.collection.update).not.toHaveBeenCalled();
    expect(h.design()).toMatchObject({
      ...live,
      status: CollectionStatus.PUBLISHED,
    });
  });

  it('shows the reviewer the proposed text with the live text beside it', async () => {
    const h = harness();
    const submission = await stage(h);
    const target = await (h.service as any).getSubmissionTarget(submission);
    expect(target).toMatchObject({
      title: revision.title,
      description: revision.description,
      status: CollectionStatus.PUBLISHED,
      liveRevision: {
        liveTitle: live.title,
        liveDescription: live.description,
      },
    });
  });

  it('writes the edit to the live design only when an admin approves it', async () => {
    const h = harness();
    const submission = await stage(h);

    await h.service.reviewSubmission({
      submissionId: submission.id,
      adminUserId: 'admin-1',
      action: 'approve',
    });

    expect(h.design()).toMatchObject({
      ...revision,
      status: CollectionStatus.PUBLISHED,
    });
    expect(h.prisma.collectionMedia.updateMany).not.toHaveBeenCalled();
    expect(h.submissions[0].status).toBe(ContentSubmissionStatus.APPROVED);
  });

  it('keeps the live design published with its approved text when the edit is rejected', async () => {
    const h = harness();
    const submission = await stage(h);

    await h.service.reviewSubmission({
      submissionId: submission.id,
      adminUserId: 'admin-1',
      action: 'reject',
      reasonCode: ContentReviewReasonCode.UNSAFE_OR_FALSE_CLAIM,
    });

    expect(h.prisma.collection.update).not.toHaveBeenCalled();
    expect(h.design()).toMatchObject({
      ...live,
      status: CollectionStatus.PUBLISHED,
    });
    expect(h.submissions[0].status).toBe(ContentSubmissionStatus.REJECTED);
  });

  it('refuses a stale decision when the live design changed after the edit was staged', async () => {
    const h = harness();
    const submission = await stage(h);
    h.prisma.collectionMedia.findMany.mockResolvedValue([
      ...media.slice(0, 3),
      { fileUploadId: 'f9', viewSlot: 'RIGHT' },
    ]);

    await expect(
      h.service.reviewSubmission({
        submissionId: submission.id,
        adminUserId: 'admin-1',
        action: 'approve',
      }),
    ).rejects.toThrow('Content changed after submission');
    expect(h.design()).toMatchObject(live);
  });
});
