import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { roundCurrencyMoney } from 'src/common/utils/money.util';

const COMMISSION_RULE_SCOPE = {
  PLATFORM: 'PLATFORM',
  BRAND: 'BRAND',
} as const;

type CommissionRuleScope =
  (typeof COMMISSION_RULE_SCOPE)[keyof typeof COMMISSION_RULE_SCOPE];

type CommissionOrderType = 'STANDARD_ORDER' | 'CUSTOM_ORDER';

type ResolveCommissionRuleParams = {
  brandId?: string | null;
  currency?: string | null;
  at?: Date;
  orderType?: CommissionOrderType;
};

type CommissionClient = PrismaService | Prisma.TransactionClient;

@Injectable()
export class CommissionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly systemConfigService: SystemConfigService,
  ) {}

  async listRules() {
    return (this.prisma as any).commissionRule.findMany({
      orderBy: [
        { scope: 'asc' },
        { isDefault: 'desc' },
        { effectiveFrom: 'desc' },
      ],
    });
  }

  async createRule(
    data: Record<string, unknown>,
    tx?: Prisma.TransactionClient,
  ) {
    const client = this.getClient(tx);
    return this.persistRule(client, null, data);
  }

  async updateRule(
    id: string,
    data: Record<string, unknown>,
    tx?: Prisma.TransactionClient,
  ) {
    const client = this.getClient(tx);
    return this.persistRule(client, id, data);
  }

  async resolveRule(
    params: ResolveCommissionRuleParams,
    tx?: Prisma.TransactionClient,
  ) {
    const at = params.at ?? new Date();
    const client = this.getClient(tx);

    const brandRule =
      params.brandId &&
      (await this.findActiveRule(
        client,
        {
          scope: COMMISSION_RULE_SCOPE.BRAND,
          brandId: params.brandId,
        },
        params.currency,
        at,
      ));

    if (brandRule) {
      return {
        ruleId: brandRule.id as string,
        scope: brandRule.scope as CommissionRuleScope,
        ratePercent: Number(brandRule.ratePercent),
        minFeeAmount: brandRule.minFeeAmount
          ? Number(brandRule.minFeeAmount)
          : null,
        maxFeeAmount: brandRule.maxFeeAmount
          ? Number(brandRule.maxFeeAmount)
          : null,
        source: 'RULE' as const,
      };
    }

    const platformRule = await this.findActiveRule(
      client,
      {
        scope: COMMISSION_RULE_SCOPE.PLATFORM,
      },
      params.currency,
      at,
    );

    if (platformRule) {
      return {
        ruleId: platformRule.id as string,
        scope: platformRule.scope as CommissionRuleScope,
        ratePercent: Number(platformRule.ratePercent),
        minFeeAmount: platformRule.minFeeAmount
          ? Number(platformRule.minFeeAmount)
          : null,
        maxFeeAmount: platformRule.maxFeeAmount
          ? Number(platformRule.maxFeeAmount)
          : null,
        source: 'RULE' as const,
      };
    }

    const fallbackRate = await this.systemConfigService.getNumber(
      this.getFallbackConfigKey(params.orderType),
    );
    return {
      ruleId: null,
      scope: COMMISSION_RULE_SCOPE.PLATFORM,
      ratePercent: fallbackRate,
      minFeeAmount: null,
      maxFeeAmount: null,
      source: 'SYSTEM_CONFIG' as const,
    };
  }

  async resolveRulesBatch(
    params: ResolveCommissionRuleParams[],
    tx?: Prisma.TransactionClient,
  ) {
    const result: Awaited<ReturnType<CommissionService['resolveRule']>>[] = [];
    const fallback = new Map<string, Promise<number>>();
    const client = this.getClient(tx);
    for (let offset = 0; offset < params.length; offset += 500) {
      const batch = params.slice(offset, offset + 500);
      const requests = batch.map((request, position) => ({
        position,
        brandId: request.brandId ?? null,
        currency: request.currency ?? null,
        at: (request.at ?? new Date()).toISOString(),
      }));
      const rows = await client.$queryRaw<
        Array<{
          position: number;
          id: string | null;
          scope: CommissionRuleScope;
          ratePercent: Prisma.Decimal;
          minFeeAmount: Prisma.Decimal | null;
          maxFeeAmount: Prisma.Decimal | null;
        }>
      >(Prisma.sql`
        SELECT r.position, c.id, c.scope, c."ratePercent", c."minFeeAmount", c."maxFeeAmount"
        FROM jsonb_to_recordset(${JSON.stringify(requests)}::jsonb) AS r(position int, "brandId" uuid, currency text, at timestamp)
        LEFT JOIN LATERAL (
          SELECT c.id, c.scope, c."ratePercent", c."minFeeAmount", c."maxFeeAmount"
          FROM "CommissionRule" c
          WHERE c."isActive"=true AND c."effectiveFrom"<=r.at AND (c."effectiveTo" IS NULL OR c."effectiveTo">=r.at)
            AND ((c.scope='BRAND' AND c."brandId"=r."brandId") OR c.scope='PLATFORM')
            AND (c.currency=r.currency OR c.currency IS NULL)
          ORDER BY CASE WHEN c.scope='BRAND' THEN 0 ELSE 1 END,
            CASE WHEN c.currency=r.currency THEN 0 ELSE 1 END, c."isDefault" DESC, c."effectiveFrom" DESC, c.id
          LIMIT 1
        ) c ON true ORDER BY r.position
      `);
      for (const row of rows) {
        if (row.id) {
          result.push({
            ruleId: row.id,
            scope: row.scope,
            ratePercent: Number(row.ratePercent),
            minFeeAmount:
              row.minFeeAmount === null ? null : Number(row.minFeeAmount),
            maxFeeAmount:
              row.maxFeeAmount === null ? null : Number(row.maxFeeAmount),
            source: 'RULE',
          });
        } else {
          const key = this.getFallbackConfigKey(batch[row.position].orderType);
          if (!fallback.has(key))
            fallback.set(key, this.systemConfigService.getNumber(key));
          result.push({
            ruleId: null,
            scope: COMMISSION_RULE_SCOPE.PLATFORM,
            ratePercent: await fallback.get(key)!,
            minFeeAmount: null,
            maxFeeAmount: null,
            source: 'SYSTEM_CONFIG',
          });
        }
      }
    }
    return result;
  }

  async calculateBreakdownsBatch(
    inputs: Array<{ amount: number; params: ResolveCommissionRuleParams }>,
    tx?: Prisma.TransactionClient,
  ) {
    const rules = await this.resolveRulesBatch(
      inputs.map((input) => input.params),
      tx,
    );
    return rules.map((rule, index) =>
      this.applyBreakdown(inputs[index].amount, rule),
    );
  }

  async calculateBreakdown(
    amount: number,
    params: ResolveCommissionRuleParams,
    tx?: Prisma.TransactionClient,
  ) {
    const resolved = await this.resolveRule(params, tx);
    return this.applyBreakdown(amount, resolved);
  }

  private applyBreakdown(
    amount: number,
    resolved: Awaited<ReturnType<CommissionService['resolveRule']>>,
  ) {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new BadRequestException(
        'Commission calculation amount must be a finite non-negative number',
      );
    }
    if (
      !Number.isFinite(resolved.ratePercent) ||
      resolved.ratePercent < 0 ||
      resolved.ratePercent > 100
    ) {
      throw new BadRequestException(
        'Commission ratePercent must be between 0 and 100',
      );
    }
    if (
      resolved.minFeeAmount !== null &&
      (!Number.isFinite(resolved.minFeeAmount) || resolved.minFeeAmount < 0)
    ) {
      throw new BadRequestException(
        'Commission minFeeAmount must be a finite non-negative number',
      );
    }
    if (
      resolved.maxFeeAmount !== null &&
      (!Number.isFinite(resolved.maxFeeAmount) || resolved.maxFeeAmount < 0)
    ) {
      throw new BadRequestException(
        'Commission maxFeeAmount must be a finite non-negative number',
      );
    }
    if (
      resolved.minFeeAmount !== null &&
      resolved.maxFeeAmount !== null &&
      resolved.minFeeAmount > resolved.maxFeeAmount
    ) {
      throw new BadRequestException(
        'Commission minFeeAmount cannot exceed maxFeeAmount',
      );
    }

    const grossAmount = this.roundMoney(amount);
    let commissionAmount = new Prisma.Decimal(grossAmount)
      .times(new Prisma.Decimal(resolved.ratePercent))
      .dividedBy(100)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      .toNumber();

    if (resolved.minFeeAmount !== null) {
      commissionAmount = Math.max(
        commissionAmount,
        this.roundMoney(resolved.minFeeAmount),
      );
    }
    if (resolved.maxFeeAmount !== null) {
      commissionAmount = Math.min(
        commissionAmount,
        this.roundMoney(resolved.maxFeeAmount),
      );
    }

    commissionAmount = this.roundMoney(commissionAmount);
    if (commissionAmount > grossAmount) {
      throw new BadRequestException(
        'Calculated commission exceeds gross order amount and would create negative brand earnings',
      );
    }

    const netAmount = new Prisma.Decimal(grossAmount)
      .minus(new Prisma.Decimal(commissionAmount))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      .toNumber();

    return {
      ...resolved,
      grossAmount,
      commissionAmount,
      netAmount,
    };
  }

  private validateRulePayload(
    data: Record<string, unknown>,
    existing?: Record<string, any> | null,
  ) {
    const mergedScope = (data.scope ?? existing?.scope ?? COMMISSION_RULE_SCOPE.PLATFORM) as CommissionRuleScope;
    if (
      mergedScope !== COMMISSION_RULE_SCOPE.PLATFORM &&
      mergedScope !== COMMISSION_RULE_SCOPE.BRAND
    ) {
      throw new BadRequestException(`Unsupported commission rule scope: ${String(mergedScope)}`);
    }

    const mergedBrandId =
      data.brandId !== undefined ? data.brandId : (existing?.brandId ?? null);
    if (mergedScope === COMMISSION_RULE_SCOPE.BRAND && !String(mergedBrandId ?? '').trim()) {
      throw new BadRequestException('Brand-scoped commission rules require a brandId');
    }
    if (mergedScope === COMMISSION_RULE_SCOPE.PLATFORM && mergedBrandId != null) {
      throw new BadRequestException('Platform-scoped commission rules cannot target a specific brandId');
    }

    if (data.name !== undefined || !existing) {
      const name = String(data.name ?? '').trim();
      if (!name || name.length > 120) {
        throw new BadRequestException('Commission rule name must be between 1 and 120 characters');
      }
    }

    if (data.currency !== undefined) {
      if (data.currency !== null) {
        const normalizedCurrency = String(data.currency).trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(normalizedCurrency)) {
          throw new BadRequestException(`Invalid commission rule currency: ${String(data.currency)}`);
        }
      }
    }

    const rawRate =
      data.ratePercent !== undefined ? data.ratePercent : existing?.ratePercent;
    const ratePercent = Number(rawRate);
    if (!Number.isFinite(ratePercent) || ratePercent < 0 || ratePercent > 100) {
      throw new BadRequestException('Commission rule ratePercent must be between 0 and 100');
    }

    const rawMin =
      data.minFeeAmount !== undefined ? data.minFeeAmount : (existing?.minFeeAmount ?? null);
    const minFeeAmount = rawMin == null ? null : Number(rawMin);
    if (minFeeAmount !== null && (!Number.isFinite(minFeeAmount) || minFeeAmount < 0)) {
      throw new BadRequestException('Commission rule minFeeAmount must be a finite non-negative number');
    }

    const rawMax =
      data.maxFeeAmount !== undefined ? data.maxFeeAmount : (existing?.maxFeeAmount ?? null);
    const maxFeeAmount = rawMax == null ? null : Number(rawMax);
    if (maxFeeAmount !== null && (!Number.isFinite(maxFeeAmount) || maxFeeAmount < 0)) {
      throw new BadRequestException('Commission rule maxFeeAmount must be a finite non-negative number');
    }

    if (
      minFeeAmount !== null &&
      maxFeeAmount !== null &&
      minFeeAmount > maxFeeAmount
    ) {
      throw new BadRequestException('Commission rule minFeeAmount cannot exceed maxFeeAmount');
    }

    const rawEffectiveFrom =
      data.effectiveFrom !== undefined ? data.effectiveFrom : existing?.effectiveFrom;
    const effectiveFrom =
      rawEffectiveFrom instanceof Date
        ? rawEffectiveFrom
        : new Date(String(rawEffectiveFrom ?? ''));
    if (Number.isNaN(effectiveFrom.getTime())) {
      throw new BadRequestException('Commission rule effectiveFrom must be a valid date');
    }

    const rawEffectiveTo =
      data.effectiveTo !== undefined ? data.effectiveTo : (existing?.effectiveTo ?? null);
    if (rawEffectiveTo !== null && rawEffectiveTo !== undefined) {
      const effectiveTo =
        rawEffectiveTo instanceof Date
          ? rawEffectiveTo
          : new Date(String(rawEffectiveTo));
      if (Number.isNaN(effectiveTo.getTime())) {
        throw new BadRequestException('Commission rule effectiveTo must be a valid date');
      }
      if (effectiveFrom.getTime() > effectiveTo.getTime()) {
        throw new BadRequestException('Commission rule effectiveFrom cannot be after effectiveTo');
      }
    }
  }

  private async persistRule(
    client: CommissionClient,
    id: string | null,
    data: Record<string, unknown>,
  ) {
    const performWrite = async (tx: CommissionClient) => {
      const existing = id
        ? await (tx as any).commissionRule.findUnique({ where: { id } })
        : null;
      if (id && !existing) {
        throw new NotFoundException('Commission rule not found');
      }

      this.validateRulePayload(data, existing);

      const normalizedDefault =
        data.isDefault !== undefined
          ? data.isDefault === true
          : existing?.isDefault === true;
      const normalizedScope =
        ((data.scope ?? existing?.scope) as CommissionRuleScope | undefined) ??
        undefined;
      const resolvedBrandId =
        data.brandId !== undefined ? data.brandId : existing?.brandId;
      const normalizedBrandId =
        typeof resolvedBrandId === 'string' ? resolvedBrandId : null;

      if (normalizedDefault) {
        await (tx as any).commissionRule.updateMany({
          where: {
            ...(normalizedScope ? { scope: normalizedScope } : {}),
            ...(normalizedBrandId
              ? { brandId: normalizedBrandId }
              : { brandId: null }),
            ...(id ? { id: { not: id } } : {}),
          },
          data: { isDefault: false },
        });
      }

      if (!id) {
        return (tx as any).commissionRule.create({ data });
      }

      return (tx as any).commissionRule.update({
        where: { id },
        data,
      });
    };

    if (client === this.prisma) {
      return withSecurityTransaction(this.prisma, (tx) => performWrite(tx));
    }

    return performWrite(client);
  }

  private async findActiveRule(
    client: CommissionClient,
    baseWhere: Record<string, unknown>,
    currency: string | null | undefined,
    at: Date,
  ) {
    if (currency) {
      const exact = await (client as any).commissionRule.findFirst({
        where: {
          ...baseWhere,
          currency,
          isActive: true,
          effectiveFrom: { lte: at },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: at } }],
        },
        orderBy: [{ isDefault: 'desc' }, { effectiveFrom: 'desc' }],
      });

      if (exact) {
        return exact;
      }
    }

    return (client as any).commissionRule.findFirst({
      where: {
        ...baseWhere,
        currency: null,
        isActive: true,
        effectiveFrom: { lte: at },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: at } }],
      },
      orderBy: [{ isDefault: 'desc' }, { effectiveFrom: 'desc' }],
    });
  }

  private getClient(tx?: Prisma.TransactionClient): CommissionClient {
    return tx ?? this.prisma;
  }

  private getFallbackConfigKey(orderType?: CommissionOrderType) {
    if (orderType === 'STANDARD_ORDER') {
      return 'finance.commission.standardOrderPercent';
    }
    if (orderType === 'CUSTOM_ORDER') {
      return 'finance.commission.customOrderPercent';
    }
    return 'finance.commission.defaultPercent';
  }

  private roundMoney(value: number) {
    return roundCurrencyMoney(value, 'NGN');
  }
}
