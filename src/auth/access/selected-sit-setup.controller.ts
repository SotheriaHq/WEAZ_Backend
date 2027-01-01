import { Body, Controller, Header, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { IsPublic } from '../decorator/is-public.decorator';
import { ThrottleByClientAddress } from '../decorator/throttle-by-client-address.decorator';
import { SelectedSitSetupRequestBoundary, type SetupRoute } from './selected-sit-setup-request-boundary';

/** PRIVATE: deliberately unregistered. Exact public methods accept only the selected opaque proof flow.
 * Do not add to AuthModule until independent trust/deployment and complete route/abuse CI verification.
 */
@Controller('auth/selected-sit-setup')
@IsPublic()
@ThrottleByClientAddress()
export class SelectedSitSetupController {
  constructor(private readonly boundary: SelectedSitSetupRequestBoundary) {}
  private run(route: SetupRoute, req: Request, body: unknown) {
    return this.boundary.execute({ route, body, ip: req.ip ?? '', secure: req.secure === true,
      origin: req.headers.origin, contentType: req.headers['content-type'],
      queryPresent: String(req.originalUrl ?? req.url ?? '').includes('?'),
      capabilityHeader: req.headers['x-aru-selected-setup-capability'],
      ordinaryAuthPresent: req.headers.authorization !== undefined || req.headers.cookie !== undefined,
    });
  }

  @Post('password/request')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @Header('Referrer-Policy','no-referrer')
  @Header('X-Content-Type-Options','nosniff')
  passwordRequest(@Req() req: Request,@Body() body: unknown) { return this.run('password/request',req,body); }

  @Post('password/confirm')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @Header('Referrer-Policy','no-referrer')
  @Header('X-Content-Type-Options','nosniff')
  passwordConfirm(@Req() req: Request,@Body() body: unknown) { return this.run('password/confirm',req,body); }

  @Post('mailbox/request')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @Header('Referrer-Policy','no-referrer')
  @Header('X-Content-Type-Options','nosniff')
  mailboxRequest(@Req() req: Request,@Body() body: unknown) { return this.run('mailbox/request',req,body); }

  @Post('mailbox/confirm')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @Header('Referrer-Policy','no-referrer')
  @Header('X-Content-Type-Options','nosniff')
  mailboxConfirm(@Req() req: Request,@Body() body: unknown) { return this.run('mailbox/confirm',req,body); }

  @Post('factor/begin')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @Header('Referrer-Policy','no-referrer')
  @Header('X-Content-Type-Options','nosniff')
  factorBegin(@Req() req: Request,@Body() body: unknown) { return this.run('factor/begin',req,body); }

  @Post('factor/confirm')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @Header('Referrer-Policy','no-referrer')
  @Header('X-Content-Type-Options','nosniff')
  factorConfirm(@Req() req: Request,@Body() body: unknown) { return this.run('factor/confirm',req,body); }

  @Post('cancel')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @Header('Referrer-Policy','no-referrer')
  @Header('X-Content-Type-Options','nosniff')
  cancel(@Req() req: Request,@Body() body: unknown) { return this.run('cancel',req,body); }
}
