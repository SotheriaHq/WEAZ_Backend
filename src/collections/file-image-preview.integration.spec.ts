import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { CollectionsService } from './collections.service';

const databaseUrl = process.env.QUEUE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration('bounded public feed image preview relation (real PostgreSQL)', () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let service: CollectionsService;
  const ownerId = randomUUID();
  const collectionIds = Array.from({ length: 12 }, () => randomUUID());
  const privateId = randomUUID();
  const fileIds: string[] = [];
  let queries: string[] = [];

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !url.pathname.startsWith('/wiez_queue_validation_')) {
      throw new Error('Preview test requires isolated local queue validation database');
    }
    pool = new Pool({ connectionString: databaseUrl, max: 4 });
    const loggedPrisma = new PrismaClient({ adapter: new PrismaPg(pool), log: [{ emit: 'event', level: 'query' }] });
    loggedPrisma.$on('query', event => queries.push(event.query));
    prisma = loggedPrisma;
    service = new CollectionsService(prisma as any, {} as any, {} as any,
      { getPublicDisplayUrl: (file: { s3Url?: string }) => file.s3Url ?? null } as any, {} as any);
    await prisma.user.create({ data: { id: ownerId, username: 'preview-' + ownerId, email: ownerId + '@example.invalid', type: 'BRAND' } });
    for (const collectionId of [...collectionIds, privateId]) {
      await prisma.collection.create({ data: { id: collectionId, ownerId, title: 'Synthetic preview fixture', domain: 'DESIGN', status: 'PUBLISHED', visibility: collectionId === privateId ? 'PRIVATE' : 'PUBLIC' } });
      for (let orderIndex = 0; orderIndex < 2; orderIndex++) {
        const fileId = randomUUID(); fileIds.push(fileId);
        await prisma.fileUpload.create({ data: {
          id: fileId, userId: ownerId, originalName: 'fixture.webp', fileName: 'fixture.webp',
          s3Key: 'synthetic/' + fileId, s3Url: 'https://example.invalid/' + fileId, fileType: 'POST_IMAGE',
          mimeType: 'image/webp', size: 20, width: 640, height: 960, processingStatus: 'READY', assetVersion: 2,
        } });
        await prisma.collectionMedia.create({ data: { id: randomUUID(), collectionId, fileUploadId: fileId, mediaType: 'POST_IMAGE', orderIndex } });
        await prisma.fileImagePreview.create({ data: { fileUploadId: fileId, assetVersion: 2, blurHash: 'LWG@{1541]|{zpOBbHsARioMbHay', dominantColor: '#c75a96' } });
      }
    }
  }, 30000);

  afterAll(async () => {
    if (prisma) {
      await prisma.collection.deleteMany({ where: { ownerId } });
      await prisma.fileUpload.deleteMany({ where: { userId: ownerId } });
      await prisma.user.deleteMany({ where: { id: ownerId } });
      await prisma.$disconnect();
    }
    if (pool) await pool.end();
  }, 30000);

  it('loads metadata with fixed query count for one versus 12 published collections, never private by default', async () => {
    const include = (service as any).marketFeedInclude();
    const fetch = async (ids: string[]) => {
      queries = [];
      const rows = await prisma.collection.findMany({
        where: { id: { in: ids }, domain: 'DESIGN', status: 'PUBLISHED', visibility: 'PUBLIC', deletedAt: null },
        include,
      }) as any[];
      const count = queries.length;
      expect(count).toBeGreaterThan(0);
      expect(queries.some(query => query.includes('FileImagePreview'))).toBe(true);
      return { rows, count };
    };
    const one = await fetch(collectionIds.slice(0,1));
    const many = await fetch([...collectionIds, privateId]);
    expect(one.rows).toHaveLength(1);
    expect(many.rows).toHaveLength(12);
    expect(many.count).toBe(one.count);
    expect(many.rows.flatMap(row => row.medias)).toHaveLength(24);
    for (const row of many.rows) for (const entry of row.medias) {
      const dto = await (service as any).buildFeedMediaAsset({ id: entry.id, file: entry.file, allowPublicPreview: true });
      expect(dto).toMatchObject({ blurHash: 'LWG@{1541]|{zpOBbHsARioMbHay', dominantColor: '#c75a96', aspectRatio: 2/3 });
    }
    const ordinaryRead = await prisma.fileUpload.findUnique({ where: { id: fileIds[0] } });
    expect(ordinaryRead).not.toHaveProperty('imagePreview');
    expect(ordinaryRead).not.toHaveProperty('blurHash');
  });
});
