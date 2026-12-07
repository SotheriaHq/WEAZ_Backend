import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';

@Injectable()
export class SizingDataGuard implements OnModuleInit {
  private readonly logger = new Logger(SizingDataGuard.name);

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    const report = await this.inspect();
    if (report.usable) {
      this.logger.log(
        `Sizing data OK — ${report.approvedVersions} approved chart version(s), ${report.rows} row(s).`,
      );
      return;
    }

    this.logger.error(
      [
        'SIZING DATA MISSING — no approved size chart rows are available.',
        `charts=${report.charts} approvedVersions=${report.approvedVersions} rows=${report.rows}`,
        'Every size estimate will return null and every shopper sees a blank size.',
        'Fix: npx ts-node -T -r tsconfig-paths/register prisma/seed_size_charts.ts',
      ].join(' '),
    );
  }

  async inspect(): Promise<{
    charts: number;
    approvedVersions: number;
    rows: number;
    usable: boolean;
  }> {
    const prisma = this.prisma as any;
    const [charts, approvedVersions, rows] = await Promise.all([
      prisma.sizeChart.count(),
      prisma.sizeChartVersion.count(),
      prisma.sizeChartRow.count(),
    ]);
    return {
      charts,
      approvedVersions,
      rows,
      usable: rows > 0 && approvedVersions > 0,
    };
  }
}
