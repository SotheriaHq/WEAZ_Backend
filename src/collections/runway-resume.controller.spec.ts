import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as jwt from 'jsonwebtoken';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { CollectionsController } from './collections.controller';
import { CollectionsService } from './collections.service';
import { CollectionSchedulerService } from './collection-scheduler.service';
import { EventsGateway } from '../realtime/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { JwtStrategy } from '../auth/strategy/jwt.strategy';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guard/optional-jwt-auth.guard';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor';

describe('Runway opt-in resume mounted HTTP actor precondition',()=>{
  let app:INestApplication;
  let omitSelectedMarker=false;
  const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const first=id(1),second=id(2),firstSession=id(3),secondSession=id(4),anchor=id(90);
  const secret='synthetic-runway-mount-secret-not-real';
  const oldCookie=process.env.ACCESS_TOKEN_COOKIE;
  const getMarketFeed=jest.fn().mockResolvedValue({items:[],hasNextPage:false,nextCursor:null});
  const token=(actor:string,sid:string,key=secret)=>jwt.sign({sub:actor,sid,role:'User',type:'REGULAR',authVersion:0},key,{expiresIn:'5m'});
  beforeAll(async()=>{
    process.env.ACCESS_TOKEN_COOKIE='accessToken';
    const prisma={user:{findUnique:jest.fn(async({where,select})=>{
      if(![first,second].includes(where.id))return null;
      const sid=where.id===first?firstSession:secondSession;
      const expected=select.refreshTokens.where;
      return {id:where.id,status:'ACTIVE',role:'User',username:'fixture',type:'REGULAR',authVersion:0,mustResetPassword:false,
        ...(!omitSelectedMarker?{selectedSitSuperAdminBinding:null}:{}),
        refreshTokens:expected.id===sid&&expected.issuedAuthVersion===0?[{id:sid,userId:where.id,sessionVersion:1,issuedAuthVersion:0,riskState:'NORMAL',expiresAt:new Date(Date.now()+300000)}]:[],
        adminPermissionGrants:[]};
    })}};
    const module=await Test.createTestingModule({imports:[PassportModule.register({defaultStrategy:'jwt'})],controllers:[CollectionsController],providers:[
      JwtStrategy,JwtAuthGuard,OptionalJwtAuthGuard,
      {provide:CollectionsService,useValue:{getMarketFeed}},
      {provide:CollectionSchedulerService,useValue:{}},
      {provide:EventsGateway,useValue:{}},
      {provide:PrismaService,useValue:prisma},
      {provide:ConfigService,useValue:new ConfigService({JWT_ACCESS_SECRET:secret,ACCESS_TOKEN_COOKIE:'accessToken'})},
    ]}).overrideInterceptor(IdempotencyInterceptor).useValue({intercept:(_ctx:any,next:any)=>next.handle()}).compile();
    app=module.createNestApplication();
    app.use(cookieParser());
    await app.init();
  });
  afterAll(async()=>{
    if(oldCookie===undefined)delete process.env.ACCESS_TOKEN_COOKIE;else process.env.ACCESS_TOKEN_COOKIE=oldCookie;
    await app?.close();
  });
  const route=(viewer:'authenticated'|'guest')=>'/collections/market?resumeAnchorId='+anchor+'&resumeViewer='+viewer;
  it('accepts exact current bearer and cookie identities, rejects another same-role actor before service',async()=>{
    await request(app.getHttpServer()).get(route('authenticated')).set('authorization','Bearer '+token(first,firstSession)).set('x-runway-resume-proof',first).expect(200);
    expect(getMarketFeed.mock.calls.at(-1)?.[0]).toMatchObject({requesterId:first,resumeAnchorId:anchor});
    await request(app.getHttpServer()).get(route('authenticated')).set('cookie','accessToken='+token(second,secondSession)).set('x-runway-resume-proof',second).expect(200);
    expect(getMarketFeed.mock.calls.at(-1)?.[0]).toMatchObject({requesterId:second,resumeAnchorId:anchor});
    const count=getMarketFeed.mock.calls.length;
    const denied=await request(app.getHttpServer()).get(route('authenticated')).set('authorization','Bearer '+token(second,secondSession)).set('x-runway-resume-proof',first).expect(401);
    expect(JSON.stringify(denied.body)).not.toContain(first);expect(JSON.stringify(denied.body)).not.toContain(second);
    await request(app.getHttpServer()).get(route('authenticated')).set('cookie','accessToken='+token(first,firstSession)).set('x-runway-resume-proof',second).expect(401);
    expect(getMarketFeed.mock.calls).toHaveLength(count);
  });
  it('rejects a missing selected-authority relation before the service despite otherwise current JWTs',async()=>{
    const count=getMarketFeed.mock.calls.length;
    omitSelectedMarker=true;
    try {
      await request(app.getHttpServer()).get(route('authenticated')).set('authorization','Bearer '+token(first,firstSession)).set('x-runway-resume-proof',first).expect(401);
      await request(app.getHttpServer()).get(route('authenticated')).set('cookie','accessToken='+token(second,secondSession)).set('x-runway-resume-proof',second).expect(401);
      expect(getMarketFeed.mock.calls).toHaveLength(count);
    } finally {omitSelectedMarker=false;}
  });
  it('requires exact guest or verified authenticated scope, malformed pair denied',async()=>{
    await request(app.getHttpServer()).get(route('guest')).set('x-runway-resume-proof','guest').expect(200);
    expect(getMarketFeed.mock.calls.at(-1)?.[0]).toMatchObject({requesterId:undefined,resumeAnchorId:anchor});
    const count=getMarketFeed.mock.calls.length;
    await request(app.getHttpServer()).get(route('guest')).set('authorization','Bearer invalid').set('x-runway-resume-proof','guest').expect(401);
    await request(app.getHttpServer()).get(route('guest')).set('cookie','accessToken=invalid').set('x-runway-resume-proof','guest').expect(401);
    await request(app.getHttpServer()).get(route('guest')).set('authorization','Bearer '+token(first,firstSession)).set('x-runway-resume-proof','guest').expect(401);
    await request(app.getHttpServer()).get(route('authenticated')).set('authorization','Bearer '+token(first,firstSession,'wrong')).set('x-runway-resume-proof',first).expect(401);
    await request(app.getHttpServer()).get(route('authenticated')).set('x-runway-resume-proof',first).expect(401);
    await request(app.getHttpServer()).get(route('authenticated')).set('authorization','Bearer '+token(first,id(99))).set('x-runway-resume-proof',first).expect(401);
    await request(app.getHttpServer()).get(route('guest')).expect(401);
    await request(app.getHttpServer()).get('/collections/market?resumeAnchorId='+anchor).set('x-runway-resume-proof','guest').expect(400);
    await request(app.getHttpServer()).get('/collections/market').set('x-runway-resume-proof','guest').expect(400);
    await request(app.getHttpServer()).get(route('guest')+'&cursor=foo').set('x-runway-resume-proof','guest').expect(400);
    expect(getMarketFeed.mock.calls).toHaveLength(count);
    await request(app.getHttpServer()).get('/collections/market?tag=discover').expect(200);
    expect(getMarketFeed.mock.calls.at(-1)?.[0]).not.toHaveProperty('resumeAnchorId');
  });
});
