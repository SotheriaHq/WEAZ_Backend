import { Injectable } from '@nestjs/common';
import { buildEmailVerificationLink } from 'src/common/utils/auth-links';
import {
  issueExpiringEmailToken,
  type IssuedEmailToken,
} from '../email-link-policy';

@Injectable()
export class EmailVerificationHelperService {
  issueVerificationToken(): IssuedEmailToken {
    return issueExpiringEmailToken();
  }

  generateVerificationLink(
    verificationToken: string,
    nextPath?: string,
  ): string {
    return buildEmailVerificationLink(verificationToken, nextPath);
  }
}
