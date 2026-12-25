import type { Prisma, IsolatedCommercePilot } from '@prisma/client';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
const reject=()=>new ForbiddenException('Private local event scope mismatch');
const policy={
 PAYMENT_RESERVED:['buyerId'],
 CAPTURED:['buyerId','sellerOwnerId'],
 BRAND_ACCEPTED:['buyerId'],
 EXTENSION_REQUESTED:['buyerId'],
 DISPUTE_OPEN:['buyerId','sellerOwnerId','claimantId'],
 CLAIMED:['claimantId','approverId'],
 PERMIT_ISSUED:['claimantId','approverId'],
 HANDOFF:['buyerId','claimantId','approverId'],
 CLOSED:['buyerId','claimantId','approverId'],
} as const;
type Kind=keyof typeof policy;
export async function stagePrivateLocalEvent(tx:Prisma.TransactionClient,pilot:IsolatedCommercePilot,kind:Kind,targetId:string,worker=false){
 if(!Object.prototype.hasOwnProperty.call(policy,kind)||pilot.environment!=='sit'||pilot.revokedAt||pilot.expiresAt<=new Date()||
    (kind==='PAYMENT_RESERVED'?pilot.stage!=='INITIALIZED':pilot.stage!==kind))throw reject();
 const live=getLiveSecurityContext();
 if(worker?process.env.ARU_ISOLATED_REFUND_RUNTIME!=='exact-refund-worker-v1'||kind!=='CLOSED':
   process.env.ARU_ISOLATED_COMMERCE_RUNTIME!=='exact-commerce-api-v1'||live?.operation.privateCommerce!==true)throw reject();
 const ownedTarget=kind==='PAYMENT_RESERVED'?pilot.reference:kind==='EXTENSION_REQUESTED'?pilot.extensionRequestId:
   kind==='DISPUTE_OPEN'||kind==='CLAIMED'?pilot.disputeId:kind==='PERMIT_ISSUED'?pilot.permitId:
   kind==='HANDOFF'||kind==='CLOSED'?pilot.refundId:pilot.orderId;
 if(!ownedTarget||ownedTarget!==targetId)throw reject();
 await tx.isolatedCommerceLocalEvent.createMany({data:policy[kind].map(key=>({id:randomUUID(),pilotId:pilot.id,recipientId:pilot[key],kind,targetId})),skipDuplicates:true});
}
export function isPrivateLocalEventKind(value:string):value is Kind{return Object.prototype.hasOwnProperty.call(policy,value);}
