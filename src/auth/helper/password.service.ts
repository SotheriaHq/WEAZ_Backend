import { Injectable } from '@nestjs/common';
import * as argon2 from 'argon2';

const readPositiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const ARGON2_OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: readPositiveInt(process.env.ARGON2_MEMORY_KIB, 19456),
  timeCost: readPositiveInt(process.env.ARGON2_TIME_COST, 2),
  parallelism: readPositiveInt(process.env.ARGON2_PARALLELISM, 1),
};

@Injectable()
export class PasswordService {
  async hashPassword(password: string): Promise<string> {
    try {
      return await argon2.hash(password, ARGON2_OPTIONS);
    } catch (error) {
      throw new Error(`Failed to hash password: ${error.message}`);
    }
  }

  async verifyPassword(
    hashedPassword: string,
    plainPassword: string,
  ): Promise<boolean> {
    try {
      return await argon2.verify(hashedPassword, plainPassword);
    } catch (error) {
      throw new Error(`Failed to verify password: ${error.message}`);
    }
  }

  needsRehash(hashedPassword: string): boolean {
    try {
      return argon2.needsRehash(hashedPassword, ARGON2_OPTIONS);
    } catch {
      return false;
    }
  }
}
