import { AdminAuditAction } from '@prisma/client';
import { AdminAuditController } from '../audit/admin-audit.controller';
import { AdminAuditService } from './admin-audit.service';

const cursor = '11111111-1111-4111-8111-111111111111';
function fixture() {
  const findMany = jest.fn().mockResolvedValue([]);
  const service = new AdminAuditService({adminAuditLog:{findMany}} as any);
  const controller = new AdminAuditController(service);
  return {findMany, controller};
}

describe('Admin audit free text search', () => {
  it('searches visible action and target identity, not a Prisma enum cast or private state', async () => {
    const {findMany,controller} = fixture();
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,' dispute ');
    const where = findMany.mock.calls[0][0].where;
    expect(where).toEqual({ OR:[{action:{in:Object.values(AdminAuditAction).filter(action=>action.includes('DISPUTE'))}}, {targetType:{contains:'dispute',mode:'insensitive'}},{targetId:{contains:'dispute',mode:'insensitive'}}] });
    expect(JSON.stringify(where)).not.toMatch(/actorUserId|metadata|previousState|newState|ipAddress|userAgent/);
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,'67789266');
    expect(findMany.mock.calls[1][0].where).toEqual({OR:[{targetType:{contains:'67789266',mode:'insensitive'}},{targetId:{contains:'67789266',mode:'insensitive'}}]});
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
    const {findMany,controller}=fixture();
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,q);
    expect(findMany.mock.calls[0][0].where.OR).toContainEqual({action:{in:expect.arrayContaining([action])}});
  });
  it('finds password reset by its visible wording without searching private audit state', async () => {
    const {findMany,controller}=fixture();
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,'password reset');
    const where=findMany.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({action:{in:expect.arrayContaining([AdminAuditAction.ADMIN_USER_FORCE_PASSWORD_RESET])}});
    expect(JSON.stringify(where)).not.toMatch(/actorUserId|metadata|previousState|newState|ipAddress|userAgent/);
  });
  it('retains exact filters, bounded pagination and stable cursor order', async () => {
    const {findMany,controller}=fixture();
    await controller.list(cursor,'30',undefined,AdminAuditAction.ADMIN_DISPUTE_RESOLVE,'Dispute',undefined,'resolve');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({action:AdminAuditAction.ADMIN_DISPUTE_RESOLVE,targetType:'Dispute',OR:expect.any(Array)}),take:31,cursor:{id:cursor},skip:1,orderBy:[{createdAt:'desc'},{id:'desc'}]}));
    await controller.list(undefined,undefined,undefined,'',undefined,undefined,'   ');
    expect(findMany.mock.calls[1][0].where).toEqual({});
  });
  it('rejects invalid enum/search/page inputs with short local messages and no database read', () => {
    const {findMany,controller}=fixture();
    expect(()=>controller.list(undefined,undefined,undefined,'dispute')).toThrow('Choose a valid audit action.');
    expect(()=>controller.list(undefined,undefined,undefined,undefined,undefined,undefined,'a'.repeat(121))).toThrow('Use up to 120 characters');
    expect(()=>controller.list(undefined,'999')).toThrow('Choose a page size');
    expect(()=>controller.list('invalid')).toThrow('Invalid audit page');
    expect(findMany).not.toHaveBeenCalled();
  });
  it('treats wildcard characters literally in text target matches', async () => {
    const {findMany,controller}=fixture();
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,'a%_b');
    expect(findMany.mock.calls[0][0].where.OR).toEqual([{targetType:{contains:'a\\%\\_b',mode:'insensitive'}},{targetId:{contains:'a\\%\\_b',mode:'insensitive'}}]);
    await controller.list(undefined,'30',undefined,undefined,undefined,undefined,'_');
    expect(findMany.mock.calls[1][0].where.OR).toEqual([{targetType:{contains:'\\_',mode:'insensitive'}},{targetId:{contains:'\\_',mode:'insensitive'}}]);
  });
});
