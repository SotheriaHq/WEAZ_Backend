import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { readIsolatedRefundScope } from './isolated-refund-profile';
import { readRestrictedRefundAuthority } from './isolated-restricted-credential-authority';
import { PrivateRestrictedRefundTransport } from './isolated-restricted-refund-transport';
import { RefundProviderClient, RefundProviderError, type RefundCapture, type RefundGateway, type RefundTarget, type ProviderRefund, type ProviderRefundState } from './refund-provider.client';
import { checkedAdmissionGross, markExactAdmissionSubmitted, markExactAdmissionVerified, type ExactTestFeeRefundAdmission } from './sit-test-fee-refund-permit';
import type { ExactRestrictedPayment } from './isolated-restricted-test-paystack';
const denied=()=>new RefundProviderError('ISOLATED_RESTRICTED_PROVIDER_DENIED',true);
@Injectable()
export class PrivateRestrictedRefundProvider extends RefundProviderClient {
 constructor(private readonly prisma:PrismaService,private readonly transport:PrivateRestrictedRefundTransport){super();}
 override gateway(provider:string):RefundGateway{if(provider!=='PAYSTACK')throw denied();return 'PAYSTACK';}
 override secret():string{throw denied();}
 override verifyTransactionById():Promise<void>{return Promise.reject(denied());}
 override findByNote():Promise<ProviderRefund[]|null>{return Promise.resolve(null);}
 override webhookIdentity():null{return null;}
 private async authority(capture:RefundCapture,admission?:ExactTestFeeRefundAdmission,operationCheck?:'post'|'poll'){
   const scope=readIsolatedRefundScope();
   const value=await this.prisma.$transaction(tx=>readRestrictedRefundAuthority(tx,scope,operationCheck));
   if(capture.provider!=='PAYSTACK'||capture.providerMode!=='test'||capture.paystackEnvironment!=='test'||
      capture.paystackMerchantId!==scope.merchantId||capture.reference!==scope.reference||capture.providerTransactionId!==value.expected.transactionId||
      (capture.sandboxSubjectId!=null&&capture.sandboxSubjectId!==scope.buyerId)||capture.currency!=='NGN'||capture.refundByTransactionId)throw denied();
   if(admission&&(admission.permitId!==scope.permitId||admission.buyerId!==scope.buyerId||admission.reference!==scope.reference||
      admission.merchantId!==scope.merchantId||admission.netMinor!==scope.netMinor||admission.grossMinor!==scope.grossMinor||
      checkedAdmissionGross(capture,admission)!==scope.grossMinor))throw denied();
   return {...value,scope};
 }
 override async verifyCapture(capture:RefundCapture,admission?:ExactTestFeeRefundAdmission){
  if(!admission)throw denied();
  const {binding,expected,scope}=await this.authority(capture,admission);
  if(scope.stage!=='SUBMIT')throw denied();
  await this.transport.execute(binding,expected,'VERIFY_CAPTURE');
  await this.transport.execute(binding,expected,'REFUND_HISTORY');
  markExactAdmissionVerified(capture,admission);
 }
 private result(payload:Record<string,unknown>,expected:ExactRestrictedPayment):ProviderRefund{
  const data=payload.data as Record<string,unknown>,status=String(data.status);
  const map:Record<string,ProviderRefundState>={pending:'PENDING',processing:'PENDING',processed:'PROCESSED',failed:'FAILED','needs-attention':'NEEDS_ATTENTION'};
  if(!map[status])throw new RefundProviderError('ISOLATED_RESTRICTED_RESPONSE_MISMATCH',false);
  return {id:String(data.id),state:map[status],rawStatus:status,amount:new Prisma.Decimal(expected.netMinor.toString()).div(100),
   currency:'NGN',transactionReference:expected.reference,transactionId:expected.transactionId,note:expected.refundReference};
 }
 override async submit(capture:RefundCapture,target:RefundTarget,_note:string,admission?:ExactTestFeeRefundAdmission){
  if(!admission)throw denied();
  const {binding,expected,scope}=await this.authority(capture,admission,'post');
  if(scope.stage!=='SUBMIT'||capture.sandboxSubjectId!==scope.buyerId||target.currency!=='NGN'||!target.amount.equals(new Prisma.Decimal(expected.netMinor.toString()).div(100)))throw denied();
  markExactAdmissionSubmitted(capture,admission);
  return this.result(await this.transport.execute(binding,expected,'SUBMIT_REFUND'),expected);
 }
 override async fetch(capture:RefundCapture,providerRefundId:string){
  const {binding,expected,scope}=await this.authority(capture,undefined,'poll');
  if(scope.stage!=='POLL'||scope.providerRefundId!==providerRefundId)throw denied();
  return this.result(await this.transport.execute(binding,expected,'POLL_REFUND',providerRefundId),expected);
 }
}
