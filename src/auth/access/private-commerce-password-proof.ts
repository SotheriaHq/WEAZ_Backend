import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { PasswordService } from 'src/auth/helper/password.service';
import { LoginLockoutService } from 'src/auth/helper/login-lockout.service';
import { validateCanonicalPasswordCredentials, normalizeCanonicalLoginIdentifier, hasCanonicalLocalPassword } from 'src/auth/helper/canonical-password-verification';
import { readPrivateLoginActorIds } from './private-commerce-session-authority';
import type { readPrivateApiScope } from 'src/finance/isolated-commerce-api-readiness';
type Scope=ReturnType<typeof readPrivateApiScope>;
type Claim={scope:Scope;id:string;authVersion:number;email:string;expiresAt:number};
export type PrivateVerifiedPassword=Readonly<object>;
const proofs=new WeakMap<object,Claim>();
export function consumePrivateVerifiedPassword(proof:PrivateVerifiedPassword){
 const claim=proofs.get(proof);proofs.delete(proof);
 if(!claim||claim.expiresAt<=Date.now())return null;
 return claim;
}
@Injectable()
export class PrivatePasswordVerifier {
 private readonly logger=new Logger(PrivatePasswordVerifier.name);
 private decoy?:Promise<string>;
 constructor(private readonly prisma:PrismaService,private readonly passwordService:PasswordService,private readonly loginLockout:LoginLockoutService){}
 async verify(scope:Scope,identifier:string,password:string){
  const allowed=await readPrivateLoginActorIds(this.prisma,scope);
  const user=await validateCanonicalPasswordCredentials({prisma:this.prisma,passwordService:this.passwordService,loginLockout:this.loginLockout,
   logger:{error:()=>this.logger.error('Private canonical password verification failed')},
   normalizeLoginIdentifier:normalizeCanonicalLoginIdentifier,hasLocalPassword:hasCanonicalLocalPassword,
   runPasswordDecoy:value=>{this.decoy??=this.passwordService.hashPassword(randomBytes(24).toString('hex'));return this.decoy.then(hash=>this.passwordService.verifyPassword(hash,value)).catch(()=>{this.decoy=undefined;return false;});},
   notifyLoginLockoutSuspension:()=>this.logger.warn('Private account lockout recorded'),
   emitLoginLockoutAlert:()=>this.logger.warn('Private login lockout threshold reached'),
   rehashPasswordIfStale:(id,hash,value)=>{
    if(!this.passwordService.needsRehash(hash))return;
    void this.passwordService.hashPassword(value).then(next=>this.prisma.user.updateMany({where:{id,password:hash,passwordCredentialStatus:'ENABLED'},data:{password:next}})).catch(()=>this.logger.warn('Private password rehash deferred'));
   }},identifier,password,allowed);
  if(!user||!allowed.includes(user.id))throw this.loginLockout.buildInvalidCredentialsException();
  const proof=Object.freeze({});
  proofs.set(proof,{scope:Object.freeze({...scope}),id:user.id,authVersion:user.authVersion,email:user.email,expiresAt:Date.now()+15_000});
  return {user,proof};
 }
}
