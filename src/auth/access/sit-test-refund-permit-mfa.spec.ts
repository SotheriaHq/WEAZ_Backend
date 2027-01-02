import { randomUUID } from 'crypto';
import { enforceCriticalTransaction } from './transactional-enforcement';
import { createSecurityLease, securityRequestContext } from './security-request-context';
import type { AdaptiveOperation } from './adaptive-access.service';

describe('exact SIT test refund permit action proof',()=>{
  it('requires a digest-bound unused proof even for the normally exempt SIT SuperAdmin',async()=>{
    const original=process.env.APP_ENV;
    process.env.APP_ENV='sit';
    try {
      const actor={id:randomUUID(),sid:randomUUID(),authVersion:1,role:'SuperAdmin'};
      const proof=randomUUID()+'.'+'A'.repeat(43);
      const op:AdaptiveOperation={actor,policy:{scope:'ADMIN',sensitivity:'CRITICAL_CHANGE',action:'admin.critical-change'},method:'POST',
        route:'/admin/custom-order-queue/orders/:id/test-fee-refund-permit',path:'/admin/custom-order-queue/orders/'+randomUUID()+'/test-fee-refund-permit',
        body:{approved:true,netMinor:'11111'},operationDigest:'exact-digest',requestId:randomUUID(),requiredAdminPermissions:['disputes.refund'],requiredRoles:['SuperAdmin']};
      let used=false;
      const updateMany=jest.fn(async(input:any)=>{
        if(used||input.where.operationDigest!=='exact-digest')return {count:0};
        used=true;
        return {count:1};
      });
      const tx:any={$queryRaw:jest.fn(async()=>[]),user:{findUnique:jest.fn(async()=>({...actor,status:'ACTIVE',mustResetPassword:false,selectedSitSuperAdminBinding:null}))},
        refreshToken:{findFirst:jest.fn(async()=>({riskState:'NORMAL',parentSessionId:null}))},securityStepUpChallenge:{updateMany}};
      const run=(operation:AdaptiveOperation)=>securityRequestContext.run({operation,request:createSecurityLease()},()=>enforceCriticalTransaction(tx,operation));
      await expect(run(op)).rejects.toMatchObject({status:428});
      expect(updateMany).not.toHaveBeenCalled();
      await expect(run({...op,proof,body:{approved:true,netMinor:'22222'},operationDigest:'changed-digest'})).rejects.toMatchObject({status:428});
      await expect(run({...op,proof})).resolves.toBeUndefined();
      await expect(run({...op,proof,requestId:randomUUID()})).rejects.toMatchObject({status:428});
    } finally {if(original===undefined)delete process.env.APP_ENV;else process.env.APP_ENV=original;}
  });
});
