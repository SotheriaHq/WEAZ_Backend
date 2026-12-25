import { Injectable, Module, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';
import { readRestrictedCheckoutAuthority, assertRestrictedCheckoutWritePreflight } from './isolated-restricted-credential-authority';
import { PrivateRestrictedCheckoutTransport } from './isolated-restricted-checkout-transport';
import { PrivateIsolatedScopeModule } from './isolated-commerce-private-scope';
import { ProviderSubmissionUncertainError } from 'src/payment/paystack-transport';

@Injectable()
export class PrivateRestrictedCheckoutProvider {
 constructor(private readonly prisma:PrismaService,private readonly transport:PrivateRestrictedCheckoutTransport){}
 async assertInitializationReady(buyerId:string,email:unknown) {
   const manifest=readPrivateApiScope();
   if(manifest.providerStage!=='CHECKOUT_WRITE'||manifest.buyerId!==buyerId||typeof email!=='string')throw new ServiceUnavailableException('Private restricted checkout scope mismatch');
   await this.prisma.$transaction(async tx=>{
     await tx.$queryRaw`SELECT id FROM "IsolatedCommercePilot" WHERE id=${manifest.pilotId}::uuid FOR UPDATE`;
     const run=await tx.isolatedCommercePilot.findUnique({where:{id:manifest.pilotId}});
     const buyer=await tx.user.findUnique({where:{id:buyerId},select:{email:true,isEmailVerified:true}});
     if(!run||!buyer?.isEmailVerified||buyer.email!==email)throw new ServiceUnavailableException('Private restricted checkout scope mismatch');
     await assertRestrictedCheckoutWritePreflight(tx,run,manifest);
   });
 }
 async initialize(reference:string,email:unknown,amount:number,currency:string,callbackUrl:string,buyerId:string|null|undefined){
  const manifest=readPrivateApiScope();
  if(buyerId!==manifest.buyerId||currency!=='NGN'||typeof email!=='string'||manifest.providerStage!=='CHECKOUT_WRITE')throw new ServiceUnavailableException('Private restricted checkout scope mismatch');
  const {binding,expected}=await this.prisma.$transaction(tx=>readRestrictedCheckoutAuthority(tx,manifest,reference,'initialize',{buyerId,currency,netMinor:toExactMinorUnits(amount,'NGN'),email,callbackUrl}));
  if(expected.email!==email||expected.callbackUrl!==callbackUrl||expected.netMinor!==toExactMinorUnits(amount,'NGN'))throw new ProviderSubmissionUncertainError(reference);
  return this.transport.request(binding,expected,'initialize');
 }
 async verify(reference:string,buyerId:string|null|undefined,amount:Parameters<typeof toExactMinorUnits>[0],currency:string){
  const manifest=readPrivateApiScope();
  if(buyerId!==manifest.buyerId||currency!=='NGN'||manifest.providerStage!=='CHECKOUT_READ')throw new ServiceUnavailableException('Private restricted verification scope mismatch');
  const {binding,expected}=await this.prisma.$transaction(tx=>readRestrictedCheckoutAuthority(tx,manifest,reference,'verify',{buyerId,currency,netMinor:toExactMinorUnits(amount,'NGN')}));
  if(expected.netMinor!==toExactMinorUnits(amount,'NGN'))throw new ServiceUnavailableException('Private restricted verification amount mismatch');
  return this.transport.request(binding,expected,'verify');
 }
}
@Module({imports:[PrivateIsolatedScopeModule],providers:[PrivateRestrictedCheckoutProvider,
  {provide:PrivateRestrictedCheckoutTransport,useFactory:()=>{readPrivateApiScope();return new PrivateRestrictedCheckoutTransport(fetch);}}],
 exports:[PrivateRestrictedCheckoutProvider]})
export class PrivateRestrictedCheckoutModule {}
