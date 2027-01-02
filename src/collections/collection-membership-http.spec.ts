import { ConflictException, INestApplication, NotFoundException, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as jwt from 'jsonwebtoken';
import * as request from 'supertest';
import { CollectionsController } from './collections.controller';
import { StoreCollectionsController } from './store-collections.controller';
import { CollectionsService } from './collections.service';
import { CollectionSchedulerService } from './collection-scheduler.service';
import { EventsGateway } from '../realtime/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { JwtStrategy } from '../auth/strategy/jwt.strategy';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guard/optional-jwt-auth.guard';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor';
import { AllExceptionsFilter } from '../filters/All-exception.filter';
import { TransformInterceptor } from '../transform/transform.interceptor';

describe('Collection capacity mounted HTTP contract', () => {
  let app: INestApplication;
  const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const owner=id(1),other=id(2),ownerSession=id(3),otherSession=id(4),collectionId=id(5),productId=id(6);
  const secret='synthetic-collection-capacity-fixture-not-real';
  const token=(actor:string,sid:string)=>jwt.sign({sub:actor,sid,role:'User',type:'BRAND',authVersion:0},secret,{expiresIn:'5m'});
  const preflight=jest.fn(async(actor:string,ids:string[],target?:string)=>{
    if(actor!==owner)throw new NotFoundException('Collection not found');
    return {products:ids.map(productId=>({productId,count:3,limit:3,alreadyInCurrentCollection:target===collectionId,eligible:target===collectionId}))};
  });
  const add=jest.fn(async(_target:string,actor:string,ids:string[])=>{
    if(actor!==owner)throw new NotFoundException('Collection not found');
    throw new ConflictException({code:'COLLECTION_MAX_MEMBERSHIP',message:'Product already belongs to maximum 3 collections.',productIds:ids,conflictingCollectionIds:[collectionId]});
  });
  beforeAll(async()=>{
    const prisma={user:{findUnique:jest.fn(async({where,select})=>{
      if(![owner,other].includes(where.id))return null;
      const sid=where.id===owner?ownerSession:otherSession;
      const expected=select.refreshTokens.where;
      return {id:where.id,status:'ACTIVE',role:'User',username:'fixture',type:'BRAND',authVersion:0,mustResetPassword:false,selectedSitSuperAdminBinding:null,
        refreshTokens:expected.id===sid&&expected.issuedAuthVersion===0?[{id:sid,userId:where.id,sessionVersion:1,issuedAuthVersion:0,riskState:'NORMAL',expiresAt:new Date(Date.now()+300000)}]:[],adminPermissionGrants:[]};
    })}};
    const module=await Test.createTestingModule({imports:[PassportModule.register({defaultStrategy:'jwt'})],controllers:[CollectionsController,StoreCollectionsController],providers:[
      JwtStrategy,JwtAuthGuard,OptionalJwtAuthGuard,
      {provide:CollectionsService,useValue:{getProductMembershipCapacity:preflight,addProductsToCollection:add}},
      {provide:CollectionSchedulerService,useValue:{}},
      {provide:EventsGateway,useValue:{}},
      {provide:PrismaService,useValue:prisma},
      {provide:ConfigService,useValue:new ConfigService({JWT_ACCESS_SECRET:secret,ACCESS_TOKEN_COOKIE:'accessToken'})},
    ]}).overrideInterceptor(IdempotencyInterceptor).useValue({intercept:(_ctx:any,next:any)=>next.handle()}).compile();
    app=module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({transform:true,whitelist:true,forbidNonWhitelisted:true}));
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();
  });
  afterAll(async()=>{await app?.close();});
  it('mounts owner-scoped 200/no-store capacity under the normal response wrapper',async()=>{
    const route='/collections/membership-capacity';
    const r=await request(app.getHttpServer()).post(route).set('authorization','Bearer '+token(owner,ownerSession)).send({productIds:[productId],collectionId}).expect(200);
    expect(r.headers['cache-control']).toContain('no-store');
    expect(r.body).toMatchObject({statusCode:200,data:{products:[{productId,count:3,limit:3,alreadyInCurrentCollection:true,eligible:true}]}});
    expect(preflight).toHaveBeenLastCalledWith(owner,[productId],collectionId);
    await request(app.getHttpServer()).post(route).set('authorization','Bearer '+token(owner,ownerSession)).send({productIds:[productId,productId]}).expect(400);
    const foreign=await request(app.getHttpServer()).post(route).set('authorization','Bearer '+token(other,otherSession)).send({productIds:[productId],collectionId}).expect(404);
    expect(JSON.stringify(foreign.body)).not.toContain(productId);
    const calls=preflight.mock.calls.length;
    await request(app.getHttpServer()).post(route).send({productIds:[productId]}).expect(401);
    expect(preflight.mock.calls.length).toBe(calls);
  });
  it('forwards exact product IDs on both mounted owner-authorized add routes only',async()=>{
    for(const prefix of ['/collections','/store-collections']){
      const route=prefix+'/'+collectionId+'/add-products';
      const result=await request(app.getHttpServer()).post(route).set('authorization','Bearer '+token(owner,ownerSession)).send({productIds:[productId]}).expect(409);
      expect(result.body).toMatchObject({statusCode:409,code:'COLLECTION_MAX_MEMBERSHIP',productIds:[productId]});
      expect(result.body).not.toHaveProperty('conflictingCollectionIds');
      const foreign=await request(app.getHttpServer()).post(route).set('authorization','Bearer '+token(other,otherSession)).send({productIds:[productId]}).expect(404);
      expect(foreign.body).not.toHaveProperty('productIds');
      const calls=add.mock.calls.length;
      const anonymous=await request(app.getHttpServer()).post(route).send({productIds:[productId]}).expect(401);
      expect(anonymous.body).not.toHaveProperty('productIds');
      expect(add.mock.calls.length).toBe(calls);
    }
  });
});
