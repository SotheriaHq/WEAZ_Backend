import { Body, Controller, Header, Injectable, Post, Req, Res, UnauthorizedException, UseGuards, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import type { Request, Response } from 'express';
import { TokenService } from 'src/auth/helper/general.helper';
import { LoginDto } from 'src/auth/dto/login-auth.dto';
import { LoginLockoutService } from 'src/auth/helper/login-lockout.service';
import { PrivatePasswordVerifier } from 'src/auth/access/private-commerce-password-proof';
import { IsPublic } from 'src/auth/decorator/is-public.decorator';
import { ThrottleByClientAddress } from 'src/auth/decorator/throttle-by-client-address.decorator';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { AuthIntentGuard } from 'src/auth/guard/auth-intent.guard';
import { toAuthUserResponse } from 'src/auth/helper/prisma-select.helper';
import { isHttpsRequest } from 'src/common/middleware/security-headers';
import type { SecurityActor } from 'src/auth/access/security-actor';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';

const strict=new ValidationPipe({transform:true,whitelist:true,forbidNonWhitelisted:true});
class RefreshDto {@IsOptional() @IsString() @MaxLength(256) refreshToken?:string;}
@Injectable()
export class PrivateCommerceLoginService {
 constructor(private readonly verifier:PrivatePasswordVerifier,private readonly tokens:TokenService,private readonly lockout:LoginLockoutService){}
 async login(scope:ReturnType<typeof readPrivateApiScope>,dto:LoginDto,req:Request,res:Response){
  if(scope.providerStage!=='CONTROL'||!this.lockout.isEnabled())throw this.lockout.buildInvalidCredentialsException();
  try{
    const {user,proof}=await this.verifier.verify(scope,String(dto.identifier??dto.email??''),dto.password);
    const tokens=await this.tokens.generatePrivatePilotTokens(proof,req,res);
    return {user:toAuthUserResponse(user),...tokens,message:'Welcome Back'};
  }catch{throw this.lockout.buildInvalidCredentialsException();}
 }
}
@Controller('auth/private-commerce')
@UseGuards(AuthIntentGuard)
export class PrivateCommerceLoginRoutes {
 constructor(private readonly loginService:PrivateCommerceLoginService,private readonly tokens:TokenService,private readonly config:ConfigService){}
 @IsPublic()
 @Header('Cache-Control','no-store')
 @Post('login')
 @ThrottleByClientAddress()
 @Throttle({default:{limit:5,ttl:60000}})
 async login(@Body(strict) dto:LoginDto,@Req() req:Request,@Res({passthrough:true}) res:Response){
  return this.loginService.login(readPrivateApiScope(),dto,req,res);
 }
 @IsPublic()
 @Header('Cache-Control','no-store')
 @Post('refresh')
 @ThrottleByClientAddress()
 @Throttle({default:{limit:10,ttl:60000}})
 async refresh(@Body(strict) dto:RefreshDto,@Req() req:Request,@Res({passthrough:true}) res:Response){
  try{
    const scope=readPrivateApiScope();
    const raw=req.cookies?.[this.config.get<string>('REFRESH_TOKEN_COOKIE','refreshToken')]??dto.refreshToken;
    if(typeof raw!=='string'||scope.providerStage!=='CONTROL')throw new UnauthorizedException('Private pilot refresh unavailable');
    return await this.tokens.refreshToken(raw,req,res,scope);
  }catch(error){
    if(error instanceof UnauthorizedException)this.clear(res);
    throw error;
  }
 }
 @Header('Cache-Control','no-store')
 @Post('logout')
 @UseGuards(JwtAuthGuard)
 @Throttle({default:{limit:12,ttl:60000}})
 async logout(@Req() req:Request&{user:SecurityActor},@Res({passthrough:true}) res:Response){
  readPrivateApiScope();
  const clear=this.tokens.cookiesBelongToActor(req,req.user);
  await this.tokens.revokeCurrentSession(req.user.id,req.user.sid);
  if(clear)this.clear(res);
  return {message:'Logged out successfully'};
 }
 private clear(res:Response){
  const options={httpOnly:true,secure:this.config.get<string>('NODE_ENV','').toLowerCase()==='production'||isHttpsRequest(res.req),
   sameSite:'strict' as const,path:'/'};
  res.clearCookie(this.config.get<string>('REFRESH_TOKEN_COOKIE','refreshToken'),options);
  res.clearCookie(this.config.get<string>('ACCESS_TOKEN_COOKIE','accessToken'),options);
 }
}
