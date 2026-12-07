import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { isReservedName } from '../../common/decorators/is-not-reserved-name.decorator';

@Injectable()
export class UserHelperService {
  constructor(
    private readonly prisma: PrismaService, // Database access
  ) {}

  async generateUniqueUsername(
    firstName: string,
    lastName: string,
  ): Promise<string> {
    const clean = (s: string) =>
      (s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '')
        .replace(/[^a-z0-9]/g, '');

    const f = clean(firstName);
    const l = clean(lastName);

    const baseRaw = `${f.slice(0, 1)}${l}`;
    const MAX = 12;
    const candidateBase = baseRaw.slice(0, MAX) || f || l || 'user';
    const base = isReservedName(candidateBase) ? 'user' : candidateBase;

    if (await this.isUsernameAvailable(base)) return base;

    for (let i = 1; i <= 9999; i++) {
      const candidate = `${base}${i}`.slice(0, 15); // cap length sensibly
      if (await this.isUsernameAvailable(candidate)) return candidate;
    }

    const fallback = `${base}-${Date.now().toString().slice(-4)}`;
    if (await this.isUsernameAvailable(fallback)) return fallback;
    return `${base}${Math.floor(Math.random() * 10000)}`;
  }

  async generateUsernameFromBrand(brandFullName: string): Promise<string> {
    const clean = (s: string) =>
      (s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '')
        .replace(/[^a-z0-9]/g, '');

    const raw = clean(brandFullName);
    const slug = raw.slice(0, 14) || 'brand';
    const base = isReservedName(slug) ? 'brand' : slug;
    if (await this.isUsernameAvailable(base)) return base;

    for (let i = 1; i <= 9999; i++) {
      const candidate = `${base}${i}`;
      if (await this.isUsernameAvailable(candidate)) return candidate;
    }

    for (let j = 1000; j < 10000; j++) {
      const candidate = `${base}-${j}`;
      if (await this.isUsernameAvailable(candidate)) return candidate;
    }
    return `${base}${Math.floor(Math.random() * 100000)}`;
  }

  private async isUsernameAvailable(username: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { username },
      select: { id: true },
    });
    return !user; // True if username is not taken
  }

  async generateIndustriNumber(): Promise<string> {
    const PREFIX = 'IDT';
    const NUMBER_LENGTH = 12; // 15 digits total (3 for IDT + 12 random)

    while (true) {
      const randomDigits = Math.floor(Math.random() * 10 ** NUMBER_LENGTH)
        .toString()
        .padStart(NUMBER_LENGTH, '0');

      const industriNumber = `${PREFIX}${randomDigits}`;

      const existing = await this.prisma.brand.findUnique({
        where: { industriNumber },
        select: { id: true },
      });

      if (!existing) {
        return industriNumber; // Return unique number
      }
    }
  }
}
