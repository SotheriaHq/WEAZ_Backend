import { resolveIsolatedRestrictedTestKey, type RestrictedTestBinding } from './isolated-restricted-test-paystack';
import type { ExactRestrictedCheckout } from './isolated-restricted-credential-authority';
import { approvedPaystackHostedUrl, ProviderSubmissionUncertainError } from 'src/payment/paystack-transport';
import { ServiceUnavailableException } from '@nestjs/common';

const unavailable=()=>new ServiceUnavailableException('Private restricted checkout verification unavailable');
const object=(value:unknown)=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;
export class PrivateRestrictedCheckoutTransport {
 constructor(private readonly send:typeof fetch){}
 async request(binding:RestrictedTestBinding,expected:ExactRestrictedCheckout,operation:'initialize'|'verify'):Promise<Response>{
  const init=operation==='initialize';
  if(binding.stage!==(init?'CHECKOUT':'CHECKOUT_VERIFY')||binding.merchantId!==expected.merchantId||binding.integrationId!==expected.integrationId||
      !/^[A-Za-z0-9.=\-]{1,120}$/.test(expected.reference)||expected.netMinor<=0n||expected.netMinor>BigInt(Number.MAX_SAFE_INTEGER))throw unavailable();
  let callback:URL;try{callback=new URL(expected.callbackUrl);}catch{throw unavailable();}
  if(callback.protocol!=='https:'||callback.username||callback.password||callback.hash||
     typeof expected.email!=='string'||expected.email.length>254||!/^[^\s@]+@[^\s@]+$/.test(expected.email))throw unavailable();
  const key=resolveIsolatedRestrictedTestKey(binding,new Date());
  const url=init?'https://api.paystack.co/transaction/initialize':'https://api.paystack.co/transaction/verify/'+encodeURIComponent(expected.reference);
  const body=init?{email:expected.email,amount:Number(expected.netMinor),currency:'NGN',reference:expected.reference,
    callback_url:expected.callbackUrl,channels:['card'],metadata:{wiezReference:expected.reference,wiezChannel:'CARD',source:'aru-private-checkout'}}:undefined;
  try{
    const response=await this.send(url,{method:init?'POST':'GET',headers:{Authorization:'Bearer '+key,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},
      ...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(init?20000:10000)});
    if(!response.body)throw unavailable();
    const reader=response.body.getReader();let bytes=0;const chunks:Uint8Array[]=[];
    try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>1048576){await reader.cancel();throw unavailable();}chunks.push(value);}}
    finally{reader.releaseLock();}
    const parsed=object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if(!response.ok||!parsed||parsed.status!==true)throw unavailable();
    const data=object(parsed.data);
    if(!data||data.reference!==expected.reference)throw unavailable();
    if(init){
      if(typeof data.access_code!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(data.access_code)||
        (data.authorization_url!==undefined&&!approvedPaystackHostedUrl(data.authorization_url)))throw unavailable();
    }else{
      const id=typeof data.id==='number'&&Number.isSafeInteger(data.id)?String(data.id):data.id;
      const amount=typeof data.amount==='number'&&Number.isSafeInteger(data.amount)?String(data.amount):data.amount;
      if(data.domain!=='test'||data.currency!=='NGN'||typeof id!=='string'||!/^[1-9][0-9]{0,19}$/.test(id)||
         typeof amount!=='string'||!/^[1-9][0-9]{0,14}$/.test(amount)||
         (data.integration!==undefined&&String(data.integration)!==expected.integrationId))throw unavailable();
    }
    return new Response(JSON.stringify(parsed),{status:response.status,headers:{'Content-Type':'application/json'}});
  }catch{if(init)throw new ProviderSubmissionUncertainError(expected.reference);throw unavailable();}
 }
}
