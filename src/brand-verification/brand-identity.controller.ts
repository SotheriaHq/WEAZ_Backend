import { startIdentityCheck } from './identity-submission';
import { Body, Controller, Get, ForbiddenException, Header, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';
import { nominateIdentityApplicant } from './identity-application';
import { identityStatus, collectionReady } from './identity-status';

type Actor = { user: { id: string } };

@Controller('brands/:brandId/verification/identity')
@UseGuards(JwtAuthGuard)
export class BrandIdentityController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('status')
  @Header('Cache-Control','private, no-store')
  status(@Param('brandId',ParseUUIDPipe) brandId:string,@Req() req:Actor) {
    return identityStatus(this.prisma,brandId,req.user.id);
  }

  @Post('retry')
  @Header('Cache-Control','private, no-store')
  async retry(@Param('brandId',ParseUUIDPipe) brandId:string,@Req() req:Actor) {
    if(!collectionReady()) throw new ForbiddenException('Verification unavailable');
    await this.prisma.$executeRaw`UPDATE "BrandIdentityCheck" a SET state='SUPERSEDED', reason='APPLICANT_CORRECTION'
      FROM "IdentityCustomer" c WHERE a."customerId"=c.id AND c.subject=${req.user.id}::uuid
      AND a."brandId"=${brandId}::uuid AND a.state='FAILED'`;
    return {recorded:true};
  }

  @Post('attempts')
  @Header('Cache-Control','private, no-store')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  start(@Param('brandId', ParseUUIDPipe) brandId:string,@Body() input:unknown,@Req() req:Actor) {
    return startIdentityCheck(this.prisma,brandId,req.user.id,input);
  }

  @Post('withdraw')
  @Header('Cache-Control','private, no-store')
  async withdraw(@Param('brandId',ParseUUIDPipe) brandId:string,@Req() req:Actor) {
    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id"=${brandId}::uuid FOR UPDATE`;
      await tx.$executeRaw`UPDATE "BrandIdentityCheck" a SET "withdrawnAt"=now(),state='SUPERSEDED',
        attributes='{}',reason='CONSENT_WITHDRAWN',"inputKey"='' FROM "IdentityCustomer" c
        WHERE a."customerId"=c.id AND a."brandId"=${brandId}::uuid AND c.subject=${req.user.id}::uuid AND a."withdrawnAt" IS NULL`;
    });
    return {recorded:true};
  }

  @Post('applicant')
  @Header('Cache-Control','private, no-store')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async nominate(@Param('brandId', ParseUUIDPipe) brandId: string,
    @Body('subject', ParseUUIDPipe) subject: string, @Body('applicationId', ParseUUIDPipe) applicationId: string, @Req() req: Actor) {
    if (!collectionReady()) throw new ForbiddenException('Verification unavailable');
    await this.prisma.$transaction(tx => nominateIdentityApplicant(tx,brandId,req.user.id,subject,applicationId));
    return { recorded: true };
  }
}
