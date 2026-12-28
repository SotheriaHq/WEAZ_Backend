import { CollectionStatus } from '@prisma/client';
import { CollectionsService } from './collections.service';

function helper(gate: {
  requiresPreReview: boolean;
  publishDisabled: boolean;
}) {
  const service = Object.create(CollectionsService.prototype);
  (service as any).prisma = {
    brand: { findUnique: jest.fn(async () => ({ id: 'brand-1' })) },
  };
  (service as any).contentIntegrity = {
    evaluateBrandGate: jest.fn(async () => gate),
  };
  return (service as any).stagedLiveDesignRevision.bind(service);
}

const existing = {
  ownerId: 'owner-1',
  domain: 'DESIGN',
  status: CollectionStatus.PUBLISHED,
  title: 'Midnight Plum',
  description: 'Approved words',
  type: 'WOMEN',
};

describe('PATCH on a live design (PC-BR7)', () => {
  it('holds a pre-review brand text edit back from the live record', async () => {
    const staged = helper({ requiresPreReview: true, publishDisabled: false });
    const data: Record<string, any> = {
      title: 'Midnight Plum II',
      description: 'New words',
      metadataEditedAt: new Date(),
      visibility: 'PUBLIC',
    };

    const result = await staged(
      existing,
      { title: 'Midnight Plum II', description: 'New words' },
      data,
      { titleChanged: true, descriptionChanged: true },
    );

    expect(result).toEqual({
      brandId: 'brand-1',
      revision: {
        title: 'Midnight Plum II',
        description: 'New words',
        type: 'WOMEN',
      },
    });
    expect(data).toEqual({ visibility: 'PUBLIC' });
  });

  it('lets an auto-publish brand edit go live at once, as before', async () => {
    const staged = helper({ requiresPreReview: false, publishDisabled: false });
    const data: Record<string, any> = { title: 'Midnight Plum II' };

    await expect(
      staged(existing, { title: 'Midnight Plum II' }, data, {
        titleChanged: true,
        descriptionChanged: false,
      }),
    ).resolves.toBeNull();
    expect(data).toEqual({ title: 'Midnight Plum II' });
  });

  it('leaves saves that do not touch reviewed text, and drafts, alone', async () => {
    const staged = helper({ requiresPreReview: true, publishDisabled: false });
    await expect(
      staged(
        existing,
        { tags: ['adire'] },
        { tags: ['adire'] },
        {
          titleChanged: false,
          descriptionChanged: false,
        },
      ),
    ).resolves.toBeNull();
    await expect(
      staged(
        { ...existing, status: CollectionStatus.DRAFT },
        { title: 'x' },
        { title: 'x' },
        { titleChanged: true, descriptionChanged: false },
      ),
    ).resolves.toBeNull();
  });

  it('treats an audience change on a live design as reviewed content', async () => {
    const staged = helper({ requiresPreReview: true, publishDisabled: false });
    const data: Record<string, any> = { type: 'MEN' };
    const result = await staged(existing, { type: 'MEN' }, data, {
      titleChanged: false,
      descriptionChanged: false,
    });
    expect(result?.revision).toEqual({
      title: 'Midnight Plum',
      description: 'Approved words',
      type: 'MEN',
    });
    expect(data).toEqual({});
  });
});
