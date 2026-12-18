import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes, randomInt } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { isReservedName } from '../../common/decorators/is-not-reserved-name.decorator';

function cleanUsernamePart(value: string): string {
  return (value || '').toLowerCase().normalize('NFD')
    .replace(/\p{Diacritic}/gu, '').replace(/[^a-z0-9]/g, '');
}

@Injectable()
export class UserHelperService {
  constructor(private readonly prisma: PrismaService) {}

  async generateUniqueUsername(firstName: string, lastName: string): Promise<string> {
    const first = cleanUsernamePart(firstName);
    const last = cleanUsernamePart(lastName);
    const proposed = (`${first.slice(0, 1)}${last}` || first || last || 'user').slice(0, 12);
    return this.allocateUsername(isReservedName(proposed) ? 'user' : proposed);
  }

  async generateUsernameFromBrand(brandFullName: string): Promise<string> {
    const proposed = cleanUsernamePart(brandFullName).slice(0, 14) || 'brand';
    return this.allocateUsername(isReservedName(proposed) ? 'brand' : proposed);
  }

  private async allocateUsername(base: string): Promise<string> {
    const candidates = [base, ...Array.from({ length: 8 }, () =>
      `${base.slice(0, 7)}${randomBytes(4).toString('hex')}`,
    )];
    const occupied = await this.prisma.user.findMany({
      where: { username: { in: candidates } },
      select: { username: true },
    });
    const taken = new Set(occupied.map(({ username }) => username));
    const available = candidates.find((candidate) => !taken.has(candidate));
    if (!available) throw new ServiceUnavailableException('Could not allocate a username. Please try again.');
    return available;
  }

  async generateIndustriNumber(): Promise<string> {
    const candidates = Array.from({ length: 8 }, () =>
      `IDT${String(randomInt(0, 10 ** 12)).padStart(12, '0')}`,
    );
    const occupied = await this.prisma.brand.findMany({
      where: { industriNumber: { in: candidates } },
      select: { industriNumber: true },
    });
    const taken = new Set(occupied.map(({ industriNumber }) => industriNumber));
    const available = candidates.find((candidate) => !taken.has(candidate));
    if (!available) throw new ServiceUnavailableException('Could not allocate a brand number. Please try again.');
    return available;
  }
}
