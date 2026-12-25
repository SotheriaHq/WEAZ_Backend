import { exactRestrictedTestRequest, resolveIsolatedRestrictedTestKey, assertRestrictedTestCapture, assertRestrictedTestRefund,
  type RestrictedTestBinding, type ExactRestrictedPayment } from './isolated-restricted-test-paystack';
import { exactTestRefundHistoryEmpty, RefundProviderError } from './refund-provider.client';

type Transport=typeof fetch;
type Operation=Parameters<typeof exactRestrictedTestRequest>[2];
export class PrivateRestrictedRefundTransport {
 constructor(private readonly send:Transport){}
 async execute(binding:RestrictedTestBinding,expected:ExactRestrictedPayment,operation:Operation,refundId?:string){
  const beforeSend=()=>{
   try{
    const request=exactRestrictedTestRequest(binding,expected,operation,refundId);
    const key=resolveIsolatedRestrictedTestKey(binding,new Date());
    return {request,key};
   }catch{throw new RefundProviderError('ISOLATED_RESTRICTED_REQUEST_DENIED',true);}
  };
  const {request,key}=beforeSend();
  let payload:Record<string,unknown>;
  try{
   const response=await this.send(request.url,{method:request.method,headers:{Authorization:'Bearer '+key,Accept:'application/json',
      ...(request.body?{'Content-Type':'application/json'}:{})},...(request.body?{body:JSON.stringify(request.body)}:{}),
      redirect:'error',signal:AbortSignal.timeout(15000)});
   if(!response.ok||!response.body)throw new Error('Provider response unavailable');
   const reader=response.body.getReader();let bytes=0;const chunks:Uint8Array[]=[];
   try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>1048576){await reader.cancel();throw new Error('Provider response too large');}chunks.push(value);}}
   finally{reader.releaseLock();}
   const parsed:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));
   if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Invalid provider response');
   payload=parsed as Record<string,unknown>;
  }catch{throw new RefundProviderError('ISOLATED_RESTRICTED_PROVIDER_OUTCOME_UNKNOWN',operation!=='SUBMIT_REFUND');}
  try{
   if(operation==='VERIFY_CAPTURE')assertRestrictedTestCapture(binding,expected,payload);
   else if(operation==='REFUND_HISTORY'){if(!exactTestRefundHistoryEmpty(payload))throw new Error('History not proved empty');}
   else assertRestrictedTestRefund(binding,expected,payload,operation==='POLL_REFUND'?refundId??null:null);
  }catch{throw new RefundProviderError('ISOLATED_RESTRICTED_RESPONSE_MISMATCH',operation!=='SUBMIT_REFUND');}
  return payload;
 }
}
