import { HttpException, UnauthorizedException, type Logger } from '@nestjs/common';
import { Role, UserStatus, PasswordCredentialStatus } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { PasswordService } from './password.service';
import { LoginLockoutService } from './login-lockout.service';
import { authUserSelect, type AuthUser } from './prisma-select.helper';
const INVISIBLE_AUTH_SPACING_REGEX =
  /[\u00A0\u1680\u180E\u2000-\u200D\u202F\u205F\u2060\u3000\uFEFF]/g;
export function normalizeCanonicalLoginIdentifier(value:string){return String(value??'').normalize('NFKC').replace(INVISIBLE_AUTH_SPACING_REGEX,'').trim();}
export function hasCanonicalLocalPassword(user:{password?:string|null;passwordCredentialStatus?:PasswordCredentialStatus|null}):boolean{
 return (user.passwordCredentialStatus??PasswordCredentialStatus.ENABLED)===PasswordCredentialStatus.ENABLED&&typeof user.password==='string'&&user.password.length>0;
}
type CanonicalPasswordDependencies={
 prisma:PrismaService;
 passwordService:PasswordService;
 loginLockout:LoginLockoutService;
 logger:Pick<Logger,'error'>;
 normalizeLoginIdentifier(value:string):string;
 hasLocalPassword(user:{password?:string|null;passwordCredentialStatus?:PasswordCredentialStatus|null}):boolean;
 runPasswordDecoy(password:string):Promise<unknown>;
 notifyLoginLockoutSuspension(userId:string):void;
 emitLoginLockoutAlert(userId:string,outcome:'locked'|'suspended',lockSeconds?:number):void;
 rehashPasswordIfStale(userId:string,storedHash:string,password:string):void;
};
export async function validateCanonicalPasswordCredentials(deps:CanonicalPasswordDependencies,identifier:string,password:string,allowedActorIds?:readonly string[]) {
    const normalizedIdentifier = deps.normalizeLoginIdentifier(identifier);
    const normalizedLower = normalizedIdentifier?.toLowerCase();

    if (!normalizedIdentifier || !normalizedLower) {
      return null;
    }

    const looksLikeEmail = normalizedIdentifier.includes('@');

    try {
      const loginUserSelect = {
        ...authUserSelect,
        password: true,
        passwordCredentialStatus: true,
        adminSuspendedReason: true,
        failedLoginAttempts: true,
        lastFailedLoginAt: true,
        loginLockedUntil: true,
      };

      const user = await deps.prisma.user
        .findUnique({
          where: {
            ...(looksLikeEmail ? {email:normalizedLower}:{username:normalizedIdentifier}),
            ...(allowedActorIds?{AND:[{id:{in:[...allowedActorIds]}}]}:{}),
          },
          select: loginUserSelect,
        })
        .catch(() => null)
        .then(
          (exact) =>
            exact ??
            deps.prisma.user.findFirst({
              where: {
                ...(allowedActorIds?{AND:[{id:{in:[...allowedActorIds]}}]}:{}),
                ...(looksLikeEmail
                  ? {
                      email: {
                        equals: normalizedLower,
                        mode: 'insensitive',
                      },
                    }
                  : {
                      OR: [
                        {
                          username: {
                            equals: normalizedIdentifier,
                            mode: 'insensitive',
                          },
                        },
                        {
                          email: {
                            equals: normalizedLower,
                            mode: 'insensitive',
                          },
                        },
                      ],
                    }),
              },
              select: loginUserSelect,
            }),
        )
        .catch((dbError) => {
          deps.logger.error('Database error during user validation:', dbError);
          return null;
        });

      if (!user) {
        await deps.loginLockout.registerUnmatchedIdentifierFailure(
          normalizedLower,
          () => deps.runPasswordDecoy(password),
        );
        return null;
      }

      const {
        password: hashedPassword,
        passwordCredentialStatus,
        adminSuspendedReason,
        failedLoginAttempts,
        lastFailedLoginAt,
        loginLockedUntil,
        ...publicUser
      } = user;

      if (
        !deps.hasLocalPassword({
          password: hashedPassword,
          passwordCredentialStatus,
        })
      ) {
        await deps.loginLockout.registerUnmatchedIdentifierFailure(
          normalizedLower,
          () => deps.runPasswordDecoy(password),
        );
        return null;
      }

      const lockoutState = {
        id: user.id,
        status: user.status,
        adminSuspendedReason,
        failedLoginAttempts,
        lastFailedLoginAt,
        loginLockedUntil,
      };

      deps.loginLockout.assertLoginAllowed(lockoutState);

      const lease = await deps.loginLockout.claimPasswordEvaluation(user.id);
      try {
        let currentState = lockoutState;
        let currentHash = hashedPassword;
        let currentStatus = user.status;
        if (lease) {
          const fresh = await deps.prisma.user.findUnique({
            where: { id: user.id },
            select: {
              status: true,
              adminSuspendedReason: true,
              failedLoginAttempts: true,
              lastFailedLoginAt: true,
              password: true,
              passwordCredentialStatus: true,
            },
          });
          if (!fresh || !deps.hasLocalPassword(fresh)) {
            return null;
          }
          currentState = {
            id: user.id,
            status: fresh.status,
            adminSuspendedReason: fresh.adminSuspendedReason,
            failedLoginAttempts: fresh.failedLoginAttempts,
            lastFailedLoginAt: fresh.lastFailedLoginAt,
            loginLockedUntil: null,
          };
          currentHash = fresh.password;
          currentStatus = fresh.status;
          deps.loginLockout.assertLoginAllowed(currentState);
        }

        const isPasswordValid = await deps.passwordService
          .verifyPassword(currentHash!, password)
          .catch((verifyError) => {
            deps.logger.error('Password verification failed:', verifyError);
            return false;
          });

        if (!isPasswordValid) {
          if (!deps.loginLockout.isEnabled()) {
            return null;
          }

          const attemptResult =
            await deps.loginLockout.registerFailedPasswordAttempt(currentState);

          if (attemptResult.suspended) {
            deps.notifyLoginLockoutSuspension(user.id);
            deps.emitLoginLockoutAlert(user.id, 'suspended');
            throw deps.loginLockout.buildSuspendedException();
          }

          if (attemptResult.lockSeconds) {
            deps.emitLoginLockoutAlert(
              user.id,
              'locked',
              attemptResult.lockSeconds,
            );
            throw deps.loginLockout.buildJustLockedException(attemptResult);
          }

          throw deps.loginLockout.buildInvalidCredentialsException();
        }

        if (currentStatus !== UserStatus.ACTIVE) {
          throw new UnauthorizedException(
            'User account is suspended or deactivated. Submit a reactivation request.',
          );
        }

        if (
          user.mustResetPassword &&
          (user.role === Role.Admin || user.role === Role.SuperAdmin)
        ) {
          throw new UnauthorizedException(
            'Password reset required for this admin account before login',
          );
        }

        await deps.loginLockout.registerSuccessfulLogin({
          id: user.id,
          failedLoginAttempts: currentState.failedLoginAttempts,
          loginLockedUntil,
        });

        deps.rehashPasswordIfStale(user.id, currentHash!, password);

        return publicUser as AuthUser;
      } finally {
        await deps.loginLockout.releasePasswordEvaluation(user.id, lease);
      }
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      deps.logger.error('User validation error:', error);
      return null;
    }
  }

