import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AllExceptionsFilter } from './All-exception.filter';

describe('AllExceptionsFilter', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    jest.restoreAllMocks();
  });

  const createHost = () => {
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const request = {
      method: 'POST',
      url: '/auth/login?token=raw-token',
      path: '/auth/login',
    };
    return {
      response,
      host: {
        switchToHttp: () => ({
          getResponse: () => response,
          getRequest: () => request,
        }),
      } as any,
    };
  };

  it('forwards the step-up challenge fields clients need on a 428 security challenge', () => {
    const filter = new AllExceptionsFilter();
    const { host, response } = createHost();
    const expiresAt = new Date('2026-11-12T10:05:00.000Z');
    filter.catch(
      new HttpException(
        {
          code: 'STEP_UP_REQUIRED',
          message:
            'Verify this action with your authenticator app, passkey or recovery code.',
          action: 'store.payment_account.update',
          challengeId: '7f6a3f53-8f4e-4b8a-9d55-0f0b7c1c2a11',
          expiresAt,
          sensitivity: 'CRITICAL_CHANGE',
          serverNow: '2026-11-12T10:00:00.000Z',
          review: { title: 'Change payout account' },
          internalNote: 'must never reach the client',
        },
        428,
      ),
      host,
    );
    expect(response.status).toHaveBeenCalledWith(428);
    const body = response.json.mock.calls[0][0];
    expect(body).toMatchObject({
      statusCode: 428,
      code: 'STEP_UP_REQUIRED',
      action: 'store.payment_account.update',
      challengeId: '7f6a3f53-8f4e-4b8a-9d55-0f0b7c1c2a11',
      expiresAt,
      sensitivity: 'CRITICAL_CHANGE',
      serverNow: '2026-11-12T10:00:00.000Z',
      review: { title: 'Change payout account' },
    });
    expect(body).not.toHaveProperty('internalNote');
  });

  it('keeps every other error shape unchanged (no challenge fields outside 428 security codes)', () => {
    const filter = new AllExceptionsFilter();
    const first = createHost();
    filter.catch(
      new BadRequestException({ message: 'Bad', challengeId: 'x' }),
      first.host,
    );
    expect(first.response.json.mock.calls[0][0]).not.toHaveProperty(
      'challengeId',
    );
    const second = createHost();
    filter.catch(
      new HttpException({ code: 'SOMETHING_ELSE', challengeId: 'x' }, 428),
      second.host,
    );
    expect(second.response.json.mock.calls[0][0]).not.toHaveProperty(
      'challengeId',
    );
  });

  it('forwards only exact capped product IDs on authenticated collection add 409 without logging them', () => {
    const filter = new AllExceptionsFilter();
    const logger = jest.spyOn((filter as any).logger, 'error');
    const actorId='00000000-0000-4000-8000-000000000001';
    const collectionId='00000000-0000-4000-8000-000000000002';
    const productIds=['00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000004'];
    const path='/collections/'+collectionId+'/add-products';
    const response={status:jest.fn().mockReturnThis(),json:jest.fn()};
    const request={method:'POST',path,url:path,user:{id:actorId}};
    const host={switchToHttp:()=>({getResponse:()=>response,getRequest:()=>request})} as any;
    filter.catch(new HttpException({message:'Product already belongs to maximum 3 collections.',
      code:'COLLECTION_MAX_MEMBERSHIP',productIds,conflictingCollectionIds:[collectionId],internalNote:'must not leak'},409),host);
    expect(response.json.mock.calls[0][0]).toMatchObject({statusCode:409,code:'COLLECTION_MAX_MEMBERSHIP',productIds});
    expect(response.json.mock.calls[0][0]).not.toHaveProperty('conflictingCollectionIds');
    expect(response.json.mock.calls[0][0]).not.toHaveProperty('internalNote');
    for(const id of productIds) expect(JSON.stringify(logger.mock.calls)).not.toContain(id);
  });

  it('does not forward arbitrary, duplicate, oversized or unrelated product ID fields', () => {
    const filter=new AllExceptionsFilter();
    const id='00000000-0000-4000-8000-000000000001';
    const validPath='/collections/'+id+'/add-products';
    const cases=[
      {path:validPath,method:'POST',user:{id},status:409,code:'OTHER',ids:[id]},
      {path:validPath,method:'POST',user:{id},status:400,code:'COLLECTION_MAX_MEMBERSHIP',ids:[id]},
      {path:validPath,method:'POST',user:{id},status:409,code:'COLLECTION_MAX_MEMBERSHIP',ids:[id,id]},
      {path:validPath,method:'POST',user:{id},status:409,code:'COLLECTION_MAX_MEMBERSHIP',ids:['not-an-id']},
      {path:validPath,method:'POST',user:{id},status:409,code:'COLLECTION_MAX_MEMBERSHIP',ids:Array(101).fill(id)},
      {path:validPath,method:'GET',user:{id},status:409,code:'COLLECTION_MAX_MEMBERSHIP',ids:[id]},
      {path:'/other-route',method:'POST',user:{id},status:409,code:'COLLECTION_MAX_MEMBERSHIP',ids:[id]},
      {path:validPath,method:'POST',user:undefined,status:409,code:'COLLECTION_MAX_MEMBERSHIP',ids:[id]},
    ];
    for(const c of cases){
      const response={status:jest.fn().mockReturnThis(),json:jest.fn()};
      const request={method:c.method,path:c.path,url:c.path,user:c.user};
      filter.catch(new HttpException({message:'Capacity conflict',code:c.code,productIds:c.ids},c.status),{
        switchToHttp:()=>({getResponse:()=>response,getRequest:()=>request})
      } as any);
      expect(response.json.mock.calls[0][0]).not.toHaveProperty('productIds');
    }
  });

  it('redacts sensitive validation values and removes query strings', () => {
    const filter = new AllExceptionsFilter();
    const { host, response } = createHost();

    filter.catch(
      new BadRequestException({
        message: 'Validation failed',
        errors: [{ property: 'password', value: 'RawPassword123!' }],
      }),
      host,
    );

    const payload = response.json.mock.calls[0][0];
    expect(payload.path).toBe('/auth/login');
    expect(JSON.stringify(payload)).not.toContain('RawPassword123!');
    expect(payload.errors[0].value).toBe('[REDACTED]');
  });

  it('answers a malformed id with 400, without echoing it, and leaves other database errors at 500', () => {
    process.env.NODE_ENV = 'production';
    const filter = new AllExceptionsFilter();
    const driverError = (originalCode: string) =>
      new Prisma.PrismaClientKnownRequestError('Invalid input value', {
        code: 'P2007',
        clientVersion: 'test',
        meta: {
          driverAdapterError: {
            cause: {
              originalCode,
              originalMessage:
                'invalid input syntax for type uuid: "not-a-uuid"',
            },
          },
        },
      });

    const malformed = createHost();
    filter.catch(driverError('22P02'), malformed.host);
    expect(malformed.response.status).toHaveBeenCalledWith(400);
    const payload = malformed.response.json.mock.calls[0][0];
    expect(payload).toMatchObject({
      statusCode: 400,
      message: 'Invalid input value',
    });
    expect(JSON.stringify(payload)).not.toContain('not-a-uuid');

    const other = createHost();
    filter.catch(driverError('23514'), other.host);
    expect(other.response.status).toHaveBeenCalledWith(500);
  });

  it('does not expose stack traces or internal 500 details in production', () => {
    process.env.NODE_ENV = 'production';
    const filter = new AllExceptionsFilter();
    const loggerSpy = jest.spyOn((filter as any).logger, 'error');
    const { host, response } = createHost();

    filter.catch(
      new InternalServerErrorException('database stack secret'),
      host,
    );

    const payload = response.json.mock.calls[0][0];
    expect(JSON.stringify(payload)).not.toContain('database stack secret');
    expect(JSON.stringify(payload)).not.toContain('stack');
    expect(loggerSpy.mock.calls[0][1]).toBeUndefined();
  });

  it('emits safe security monitoring for forbidden responses', () => {
    const monitoring = { emitAlert: jest.fn() };
    const filter = new AllExceptionsFilter(monitoring as any);
    const { host } = createHost();

    filter.catch(new ForbiddenException('missing permission'), host);

    expect(monitoring.emitAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'SECURITY',
        severity: 'warning',
        event: 'http_auth_or_permission_failure',
        metadata: expect.objectContaining({
          status: 403,
          method: 'POST',
          path: '/auth/login',
        }),
      }),
    );
    expect(JSON.stringify(monitoring.emitAlert.mock.calls)).not.toContain(
      'raw-token',
    );
  });
});
