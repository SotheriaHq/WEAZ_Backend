import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from 'src/prisma/prisma.service';
import { JwtStrategy } from 'src/auth/strategy/jwt.strategy';
import type { AuthJwtClaims } from 'src/auth/dto/auth-response.dto';
import { verifyPrivateSessionBinding } from 'src/auth/access/private-commerce-session-authority';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';
@Injectable()
export class PrivateCommerceJwtStrategy extends JwtStrategy {
 constructor(private readonly scopedPrisma:PrismaService,config:ConfigService){super(scopedPrisma,config);}
 override async validate(payload:AuthJwtClaims){
  const actor=await super.validate(payload);
  await verifyPrivateSessionBinding(this.scopedPrisma,readPrivateApiScope(),actor.id,actor.sid,actor.authVersion);
  return actor;
 }
}
