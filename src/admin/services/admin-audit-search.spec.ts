import { AdminAuditAction } from '@prisma/client';
import { AdminAuditController } from '../audit/admin-audit.controller';
import { AdminAuditService } from './admin-audit.service';

const cursor = '11111111-1111-4111-8111-111111111111';
function fixture() {
  const findMany = jest.fn().mockResolvedValue([]);
  const queryRaw = jest.fn().mockResolvedValue([]);
  const service = new AdminAuditService({adminAuditLog:{findMany}, $queryRaw:queryRaw} as any);
  const controller = new AdminAuditController(service);
  return {findMany, queryRaw, controller};
}


const predicate = (query: { sql: string }) => query.sql.split('FROM "AdminAuditLog" a\n      WHERE ')[1].split('\n      ORDER BY')[0];
const patternValues = (query: { values: unknown[] }) =>
  query.values.filter(value => typeof value === 'string' && value.startsWith('%'));
describe('Admin audit free text search', () => {
  it('searches visible action and target identity, using bound typed enum parameters, not private state', async () => {
    const {findMany,queryRaw,controller} = fixture();
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,' dispute ');
    const query = queryRaw.mock.calls[0][0];
    expect(query.values.filter((value: unknown) => Object.values(AdminAuditAction).includes(value as AdminAuditAction)))
      .toEqual(Object.values(AdminAuditAction).filter(action=>action.includes('DISPUTE')));
    expect(predicate(query)).toContain('a."targetType" ILIKE ?');
    expect(predicate(query)).toContain('a."targetId" ILIKE ?');
    expect(patternValues(query)).toEqual(Array(6).fill('%dispute%'));
    expect(predicate(query)).not.toMatch(/actorUserId|metadata|previousState|newState|ipAddress|userAgent/);
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,'67789266');
    const numeric=queryRaw.mock.calls[1][0];
    expect(predicate(numeric)).not.toContain('a."action" IN');
    expect(patternValues(numeric)).toEqual(Array(6).fill('%67789266%'));
    expect(findMany).not.toHaveBeenCalled();
  });
  it.each([
    ['Brand Verified',AdminAuditAction.ADMIN_BRAND_VERIFY],
    ['Dispute Resolved',AdminAuditAction.ADMIN_DISPUTE_RESOLVE],
    ['Content Moderated',AdminAuditAction.ADMIN_COLLECTION_MODERATE],
    ['Product Moderated',AdminAuditAction.ADMIN_PRODUCT_MODERATE],
    ['Store Override Applied',AdminAuditAction.ADMIN_BRAND_STORE_OVERRIDE],
    ['Verification Note Added',AdminAuditAction.ADMIN_VERIFICATION_NOTE_CREATE],
    ['Item Unfeatured',AdminAuditAction.ADMIN_FEATURED_REMOVE],
    ['User Role Update',AdminAuditAction.ADMIN_USER_ROLE_UPDATE],
    ['Alert Acknowledged',AdminAuditAction.ADMIN_ALERT_ACKNOWLEDGE],
    ['alert',AdminAuditAction.ADMIN_ALERT_RESOLVE],
    ['ADMIN_DISPUTE_RESOLVE',AdminAuditAction.ADMIN_DISPUTE_RESOLVE],
  ])('finds the displayed label or raw enum %s', async (q,action) => {
    const {findMany,queryRaw,controller}=fixture();
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,q);
    expect(queryRaw.mock.calls[0][0].values).toContain(action);
  });
  it('finds password reset by its visible wording without searching private audit state', async () => {
    const {findMany,queryRaw,controller}=fixture();
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,'password reset');
    const query=queryRaw.mock.calls[0][0];
    expect(query.values).toContain(AdminAuditAction.ADMIN_USER_FORCE_PASSWORD_RESET);
    expect(predicate(query)).not.toMatch(/actorUserId|metadata|previousState|newState|ipAddress|userAgent/);
  });
  it('retains exact filters, bounded pagination and stable cursor order', async () => {
    const {findMany,queryRaw,controller}=fixture();
    await controller.list(cursor,'30',undefined,AdminAuditAction.ADMIN_DISPUTE_RESOLVE,'Dispute',undefined,'resolve');
    const query=queryRaw.mock.calls[0][0];
    expect(query.values).toEqual(expect.arrayContaining([AdminAuditAction.ADMIN_DISPUTE_RESOLVE,'Dispute',cursor,31]));
    expect(predicate(query)).toContain('a."action" = ?::"AdminAuditAction"');
    expect(predicate(query)).toContain('a."targetType" = ?');
    expect(predicate(query)).toContain('(a."createdAt", a."_id") < (SELECT c."createdAt", c."_id" FROM "AdminAuditLog" c WHERE c."_id" = ?::uuid)');
    expect(query.sql).toContain('ORDER BY a."createdAt" DESC, a."_id" DESC');
    expect(query.sql).toContain('LIMIT ?');
    expect(query.values[query.values.length - 1]).toBe(31);
    await controller.list(undefined,undefined,undefined,'',undefined,undefined,'   ');
    expect(findMany.mock.calls[0][0].where).toEqual({});
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
  it('rejects invalid enum/search/page inputs with short local messages and no database read', () => {
    const {findMany,queryRaw,controller}=fixture();
    expect(()=>controller.list(undefined,undefined,undefined,'dispute')).toThrow('Choose a valid audit action.');
    expect(()=>controller.list(undefined,undefined,undefined,undefined,undefined,undefined,'a'.repeat(121))).toThrow('Use up to 120 characters');
    expect(()=>controller.list(undefined,'999')).toThrow('Choose a page size');
    expect(()=>controller.list('invalid')).toThrow('Invalid audit page');
    expect(findMany).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });
  it('treats wildcard characters literally in text target matches', async () => {
    const {findMany,queryRaw,controller}=fixture();
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,'a%_b');
    expect(patternValues(queryRaw.mock.calls[0][0])).toEqual(Array(6).fill('%a\\%\\_b%'));
    expect(predicate(queryRaw.mock.calls[0][0])).not.toContain('a."action" IN');
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,'_');
    expect(patternValues(queryRaw.mock.calls[1][0])).toEqual(Array(6).fill('%\\_%'));
    expect(predicate(queryRaw.mock.calls[1][0])).not.toContain('a."action" IN');
  });
});
