import { Injectable, OnModuleDestroy, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { buildRedisConnection } from 'src/queue/queue.config';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';

type LeaseRedis=Pick<Redis,'set'|'eval'>;
type Scope=Pick<ReturnType<typeof readPrivateApiScope>,'pilotId'|'buyerId'|'providerStage'>;
export async function withDedicatedCheckoutRedisLease<T>(redis:LeaseRedis,scope:Scope,buyerId:string,ttlMs:number,work:()=>Promise<T>):Promise<T>{
 if(scope.providerStage!=='CHECKOUT_WRITE'||scope.buyerId!==buyerId||!/^[0-9a-f-]{36}$/.test(scope.pilotId)||
   !Number.isSafeInteger(ttlMs)||ttlMs<5000||ttlMs>120000)throw new ServiceUnavailableException('Private checkout lease scope denied');
 const key='aru:isolated:checkout:'+scope.pilotId+':'+buyerId;
 const owner=randomUUID();
 let acquired:boolean;
 try{acquired=(await redis.set(key,owner,'PX',ttlMs,'NX'))==='OK';}
 catch{throw new ServiceUnavailableException('Private checkout lease unavailable');}
 if(!acquired)throw new ConflictException('A checkout initialization is already in progress for this account.');
 try{return await work();}
 finally{
  try{await redis.eval('if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',1,key,owner);}
  catch{}
 }
}
@Injectable()
export class PrivateCheckoutLease implements OnModuleDestroy {
 private readonly redis:Redis;
 private connecting?:Promise<void>;
 constructor(config:ConfigService){
  readPrivateApiScope();
  this.redis=new Redis({...buildRedisConnection(config),lazyConnect:true,enableOfflineQueue:false,commandTimeout:1000,maxRetriesPerRequest:1});
  this.redis.on('error',()=>undefined);
 }
 private async client(){
  try{if(this.redis.status==='wait'&&!this.connecting)this.connecting=this.redis.connect().finally(()=>{this.connecting=undefined;});
   if(this.connecting)await this.connecting;if(this.redis.status!=='ready')throw new Error('Lease unavailable');return this.redis;
  }catch{throw new ServiceUnavailableException('Private checkout lease unavailable');}
 }
 async withLease<T>(buyerId:string,ttlMs:number,work:()=>Promise<T>){
  const live=getLiveSecurityContext(),scope=readPrivateApiScope();
  if(!live||live.operation.privateCommerce!==true||live.operation.route!=='/payment/initialize-unified'||
    live.operation.actor.id!==buyerId||scope.buyerId!==buyerId||scope.providerStage!=='CHECKOUT_WRITE')throw new ServiceUnavailableException('Private checkout lease scope denied');
  return withDedicatedCheckoutRedisLease(await this.client(),scope,buyerId,ttlMs,work);
 }
 onModuleDestroy(){this.redis.disconnect();}
}
