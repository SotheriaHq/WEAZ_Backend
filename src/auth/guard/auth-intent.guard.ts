import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorator/is-public.decorator';
import { AuthGuard } from '@nestjs/passport';
import { JwtAuthGuard } from './jwt-auth.guard';
import { OptionalJwtAuthGuard } from './optional-jwt-auth.guard';

const GUARDS_METADATA = '__guards__';

@Injectable()
export class AuthIntentGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') {
      return true;
    }

    const handler = context.getHandler();
    const cls = context.getClass();

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      handler,
      cls,
    ]);
    if (isPublic) {
      return true;
    }

    if (
      this.hasAuthenticationGuard(handler) ||
      this.hasAuthenticationGuard(cls)
    ) {
      return true;
    }

    throw new UnauthorizedException('Authentication required');
  }

  private hasAuthenticationGuard(target: unknown): boolean {
    const guards = Reflect.getMetadata(GUARDS_METADATA, target as object) as
      | unknown[]
      | undefined;
    const authenticationGuards: readonly unknown[] = [
      JwtAuthGuard,
      OptionalJwtAuthGuard,
      AuthGuard('jwt'),
    ];
    return (
      Array.isArray(guards) &&
      guards.some((guard) => authenticationGuards.includes(guard))
    );
  }
}
