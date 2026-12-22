import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CustomOrderSourceType,
  CustomFabricRuleBasisStatus,
  MeasurementPointSource,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { assertStoreCustomOrderCapability, resolveStoreCustomOrderCapabilities } from 'src/store/store-custom-order-capabilities';
import { resolveCustomOrderLeadTimeCap } from 'src/store/store-policy-constraints';
import { CustomOrderPricingService } from 'src/custom-order-pricing/custom-order-pricing.service';
import {
  CreateCustomFabricRuleBasisDto,
  CreateCustomOrderConfigurationDto,
  CustomOrderConfigurationSizeExtraYardDto,
  QueryCustomFabricRuleBasesDto,
  QueryVisibleCustomOrderConfigurationsDto,
  UpdateCustomOrderConfigurationDto,
} from './dto/custom-order-configurations.dto';
import {
  normalizeIdList as normalizeIdArray,
  normalizeMeasurementKeyList as normalizeMeasurementKeyArray,
} from '../custom-orders/custom-order-measurement-contract.util';

const BUYER_MEASUREMENT_POINT_SELECT = {
  id: true,
  key: true,
  label: true,
  description: true,
  minValueCm: true,
  maxValueCm: true,
  source: true,
  brandId: true,
} as const;
type BuyerMeasurementPoint = Prisma.MeasurementPointGetPayload<{
  select: typeof BUYER_MEASUREMENT_POINT_SELECT;
}>;
type MeasurementContractConfiguration = {
  brandId: string;
  requiredMeasurementKeys: string[];
  requiredFreeformPointIds: string[];
};

@Injectable()
export class CustomOrderConfigurationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricingService: CustomOrderPricingService,
  ) {}

  async createConfiguration(
    ownerUserId: string,
    dto: CreateCustomOrderConfigurationDto,
  ) {
    const brand = await this.resolveBrand(ownerUserId);
    await this.assertSourceOwnership(
      brand.id,
      ownerUserId,
      dto.sourceType,
      dto.sourceId,
    );
    await this.assertFreeformPointsAccessible(
      brand.id,
      dto.requiredFreeformPointIds ?? [],
    );
    const sourceTitle = await this.resolveSourceTitleSafe(
      dto.sourceType,
      dto.sourceId,
    );
    const resolvedTitle = this.resolveConfigurationTitle(
      dto.title,
      sourceTitle,
    );

    const normalizedRules = this.pricingService.validateConfigurationRules(
      dto.rules,
    );
    this.validateConfigurationGuardrails(dto, dto.rules);
    await this.assertWithinStoreLeadTime(brand.id, dto.productionLeadDays, { rushSelected: dto.rushEnabled });

    const created = await this.prisma.$transaction(async (tx) => {
      const resolvedFabricRuleBasisId = await this.resolveConfigurationBasisId(
        tx,
        brand.id,
        dto.sourceType,
        resolvedTitle,
        dto.fabricRuleBasisId,
        dto.requiredMeasurementKeys,
      );

      await this.deactivateSiblingConfigurations(
        tx,
        dto.sourceType,
        dto.sourceId,
      );

      const configuration = await tx.customOrderConfiguration.create({
        data: {
          brandId: brand.id,
          sourceType: dto.sourceType,
          sourceId: dto.sourceId,
          title: resolvedTitle,
          buyerInstructionText: dto.buyerInstructionText?.trim() || null,
          requiredMeasurementKeys: dto.requiredMeasurementKeys,
          requiredFreeformPointIds: dto.requiredFreeformPointIds ?? [],
          fabricRuleBasisId: resolvedFabricRuleBasisId,
          baseProductionCharge: new Prisma.Decimal(dto.baseProductionCharge),
          fabricCostPerYard: new Prisma.Decimal(dto.fabricCostPerYard),
          rushEnabled: dto.rushEnabled,
          rushFee: dto.rushFee ? new Prisma.Decimal(dto.rushFee) : null,
          rushProductionLeadDays: dto.rushProductionLeadDays ?? null,
          productionLeadDays: dto.productionLeadDays,
          deliveryMinDays: dto.deliveryMinDays,
          deliveryMaxDays: dto.deliveryMaxDays,
          deliveryScope: dto.deliveryScope.trim(),
          revisionPolicy: dto.revisionPolicy.trim(),
          returnPolicy: dto.returnPolicy.trim(),
          defectPolicy: dto.defectPolicy.trim(),
          fabricSourcingMode: dto.fabricSourcingMode,
          notes: this.composeConfigurationNotes(
            dto.notes,
            dto.averageBaseYards,
            dto.sizeExtraYards,
          ),
          rules: {
            create: dto.rules.map((rule) => ({
              priority: rule.priority,
              conditionsJson: rule.conditionsJson as Prisma.InputJsonValue,
              outputYards: new Prisma.Decimal(rule.outputYards),
              isFallback: Boolean(rule.isFallback),
            })),
          },
        },
        include: {
          rules: { orderBy: { priority: 'asc' } },
        },
      });

      const snapshotJson = this.buildConfigurationSnapshot(
        configuration,
        normalizedRules,
      );
      await tx.customOrderConfigurationVersion.create({
        data: {
          configurationId: configuration.id,
          version: 1,
          snapshotJson,
          createdById: ownerUserId,
        },
      });

      await this.enableSourceCustomOrdering(tx, dto.sourceType, dto.sourceId);
      return configuration;
    }).catch((error: unknown) => {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'CUSTOM_ORDER_CONFIGURATION_EXISTS',
          message: 'Custom ordering is already set up for this item.',
        });
      }
      throw error;
    });

    const hydrated = await this.prisma.customOrderConfiguration.findUnique({
      where: { id: created.id },
      include: {
        brand: { select: { id: true, name: true, ownerId: true } },
        fabricRuleBasis: true,
        rules: { orderBy: { priority: 'asc' } },
        versions: { orderBy: { version: 'desc' }, take: 1 },
      },
    });

    if (!hydrated) {
      throw new NotFoundException(
        'Custom order configuration not found after creation',
      );
    }

    return {
      statusCode: 201,
      message: 'Custom order configuration created',
      data: hydrated,
    };
  }

  async updateConfiguration(
    ownerUserId: string,
    configurationId: string,
    dto: UpdateCustomOrderConfigurationDto,
  ) {
    const brand = await this.resolveBrand(ownerUserId);
    const existing = await this.prisma.customOrderConfiguration.findFirst({
      where: { id: configurationId, brandId: brand.id },
      include: {
        rules: { orderBy: { priority: 'asc' } },
      },
    });

    if (!existing) {
      throw new NotFoundException('Custom order configuration not found');
    }

    if (dto.sourceType || dto.sourceId) {
      await this.assertSourceOwnership(
        brand.id,
        ownerUserId,
        dto.sourceType ?? existing.sourceType,
        dto.sourceId ?? existing.sourceId,
      );
    }

    const normalizedRequestedBasisId = this.normalizeBasisId(
      dto.fabricRuleBasisId,
    );
    if (normalizedRequestedBasisId) {
      await this.assertBasisAccessible(brand.id, normalizedRequestedBasisId);
    }
    if (dto.requiredFreeformPointIds) {
      await this.assertFreeformPointsAccessible(
        brand.id,
        dto.requiredFreeformPointIds,
      );
    }

    const mergedRuleDtos =
      dto.rules ??
      existing.rules.map((rule) => ({
        priority: rule.priority,
        conditionsJson: rule.conditionsJson as Record<string, unknown>,
        outputYards: String(rule.outputYards),
        isFallback: rule.isFallback,
      }));
    const normalizedRules =
      this.pricingService.validateConfigurationRules(mergedRuleDtos);
    const yardProfile =
      existing.sourceType === CustomOrderSourceType.PRODUCT &&
      (dto.sourceType ?? existing.sourceType) === CustomOrderSourceType.PRODUCT &&
      (dto.sourceId ?? existing.sourceId) === existing.sourceId
        ? this.readExistingYardProfile(existing.notes)
        : null;
    const mergedConfiguration = {
      ...existing,
      ...dto,
      sourceType: dto.sourceType ?? existing.sourceType,
      sourceId: dto.sourceId ?? existing.sourceId,
      title: dto.title ?? existing.title,
      buyerInstructionText:
        dto.buyerInstructionText ?? existing.buyerInstructionText,
      requiredMeasurementKeys:
        dto.requiredMeasurementKeys ?? existing.requiredMeasurementKeys,
      requiredFreeformPointIds:
        dto.requiredFreeformPointIds ?? existing.requiredFreeformPointIds,
      fabricRuleBasisId:
        normalizedRequestedBasisId ?? existing.fabricRuleBasisId,
      baseProductionCharge:
        dto.baseProductionCharge ?? String(existing.baseProductionCharge),
      fabricCostPerYard:
        dto.fabricCostPerYard ?? String(existing.fabricCostPerYard),
      rushEnabled: dto.rushEnabled ?? existing.rushEnabled,
      rushFee:
        dto.rushFee ??
        (existing.rushFee ? String(existing.rushFee) : undefined),
      rushProductionLeadDays:
        dto.rushProductionLeadDays ??
        existing.rushProductionLeadDays ??
        undefined,
      productionLeadDays: dto.productionLeadDays ?? existing.productionLeadDays,
      deliveryMinDays: dto.deliveryMinDays ?? existing.deliveryMinDays,
      deliveryMaxDays: dto.deliveryMaxDays ?? existing.deliveryMaxDays,
      deliveryScope: dto.deliveryScope ?? existing.deliveryScope,
      revisionPolicy: dto.revisionPolicy ?? existing.revisionPolicy,
      returnPolicy: dto.returnPolicy ?? existing.returnPolicy,
      defectPolicy: dto.defectPolicy ?? existing.defectPolicy,
      fabricSourcingMode: dto.fabricSourcingMode ?? existing.fabricSourcingMode,
      notes: dto.notes ?? existing.notes,
      averageBaseYards: dto.averageBaseYards === undefined
        ? yardProfile?.averageBaseYards
        : dto.averageBaseYards,
      sizeExtraYards: dto.sizeExtraYards === undefined
        ? yardProfile?.sizeExtraYards
        : dto.sizeExtraYards,
      rules: mergedRuleDtos,
    };
    this.validateConfigurationGuardrails(mergedConfiguration, mergedRuleDtos);
    await this.assertWithinStoreLeadTime(
      brand.id,
      mergedConfiguration.productionLeadDays,
      { rushSelected: Boolean(mergedConfiguration.rushEnabled && (!existing.rushEnabled || mergedConfiguration.sourceId !== existing.sourceId || mergedConfiguration.sourceType !== existing.sourceType)) },
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      const nextVersion = existing.currentVersion + 1;
      const resolvedTitle = this.resolveConfigurationTitle(
        mergedConfiguration.title,
        existing.title,
      );
      await this.deactivateSiblingConfigurations(
        tx,
        mergedConfiguration.sourceType,
        mergedConfiguration.sourceId,
        configurationId,
      );
      const configuration = await tx.customOrderConfiguration.update({
        where: { id: configurationId },
        data: {
          sourceType: mergedConfiguration.sourceType,
          sourceId: mergedConfiguration.sourceId,
          title: resolvedTitle,
          buyerInstructionText:
            mergedConfiguration.buyerInstructionText?.trim() || null,
          requiredMeasurementKeys: mergedConfiguration.requiredMeasurementKeys,
          requiredFreeformPointIds:
            mergedConfiguration.requiredFreeformPointIds,
          fabricRuleBasisId: mergedConfiguration.fabricRuleBasisId,
          baseProductionCharge: new Prisma.Decimal(
            mergedConfiguration.baseProductionCharge,
          ),
          fabricCostPerYard: new Prisma.Decimal(
            mergedConfiguration.fabricCostPerYard,
          ),
          rushEnabled: Boolean(mergedConfiguration.rushEnabled),
          rushFee: mergedConfiguration.rushFee
            ? new Prisma.Decimal(mergedConfiguration.rushFee)
            : null,
          rushProductionLeadDays:
            mergedConfiguration.rushProductionLeadDays ?? null,
          productionLeadDays: mergedConfiguration.productionLeadDays,
          deliveryMinDays: mergedConfiguration.deliveryMinDays,
          deliveryMaxDays: mergedConfiguration.deliveryMaxDays,
          deliveryScope: String(mergedConfiguration.deliveryScope).trim(),
          revisionPolicy: String(mergedConfiguration.revisionPolicy).trim(),
          returnPolicy: String(mergedConfiguration.returnPolicy).trim(),
          defectPolicy: String(mergedConfiguration.defectPolicy).trim(),
          fabricSourcingMode: mergedConfiguration.fabricSourcingMode,
          isActive: true,
          notes: this.composeConfigurationNotes(
            mergedConfiguration.notes,
            mergedConfiguration.averageBaseYards,
            mergedConfiguration.sizeExtraYards,
          ),
          currentVersion: nextVersion,
          rules: {
            deleteMany: {},
            create: mergedRuleDtos.map((rule) => ({
              priority: rule.priority,
              conditionsJson: rule.conditionsJson as Prisma.InputJsonValue,
              outputYards: new Prisma.Decimal(rule.outputYards),
              isFallback: Boolean(rule.isFallback),
            })),
          },
        },
        include: {
          rules: { orderBy: { priority: 'asc' } },
        },
      });

      await tx.customOrderConfigurationVersion.create({
        data: {
          configurationId: configuration.id,
          version: nextVersion,
          snapshotJson: this.buildConfigurationSnapshot(
            configuration,
            normalizedRules,
          ),
          createdById: ownerUserId,
        },
      });

      await this.enableSourceCustomOrdering(
        tx,
        mergedConfiguration.sourceType,
        mergedConfiguration.sourceId,
      );
      return configuration;
    });

    const hydrated = await this.prisma.customOrderConfiguration.findUnique({
      where: { id: updated.id },
      include: {
        brand: { select: { id: true, name: true, ownerId: true } },
        fabricRuleBasis: true,
        rules: { orderBy: { priority: 'asc' } },
        versions: { orderBy: { version: 'desc' }, take: 1 },
      },
    });

    if (!hydrated) {
      throw new NotFoundException(
        'Custom order configuration not found after update',
      );
    }

    return {
      statusCode: 200,
      message: 'Custom order configuration updated',
      data: hydrated,
    };
  }

  async getConfiguration(configurationId: string, authUserId?: string) {
    const configuration = await this.prisma.customOrderConfiguration.findUnique(
      {
        where: { id: configurationId },
        include: {
          brand: { select: { ownerId: true, name: true, policy: { select: { shippingRules: true } } } },
          fabricRuleBasis: true,
          rules: { orderBy: { priority: 'asc' } },
          versions: { orderBy: { version: 'desc' }, take: 1 },
        },
      },
    );

    if (!configuration) {
      throw new NotFoundException('Custom order configuration not found');
    }

    const isOwner = Boolean(
      authUserId && authUserId === configuration.brand.ownerId,
    );
    if (!isOwner) {
      if (!configuration.isActive || !resolveStoreCustomOrderCapabilities(configuration.brand.policy?.shippingRules).customOrdersAllowed) {
        throw new NotFoundException('Custom order configuration not found');
      }
      const sourcePublic = await this.isSourcePubliclyReadable(
        configuration.sourceType,
        configuration.sourceId,
      );
      if (!sourcePublic) {
        throw new NotFoundException('Custom order configuration not found');
      }
    }

    const points = await this.loadBuyerMeasurementPoints([configuration]);
    const normalizedConfiguration = this.withResolvedBuyerMeasurementContract(
      configuration,
      points,
    );

    return {
      statusCode: 200,
      message: 'Custom order configuration retrieved',
      data: this.projectStoreCapabilities(normalizedConfiguration, isOwner),
    };
  }

  async getActiveConfigurationForSource(
    sourceType: CustomOrderSourceType,
    sourceId: string,
    authUserId?: string,
  ) {
    const brand = authUserId
      ? await this.prisma.brand.findUnique({
          where: { ownerId: authUserId },
          select: { id: true },
        })
      : null;

    let configuration = await this.prisma.customOrderConfiguration.findFirst({
      where: {
        sourceType,
        sourceId,
        OR: brand?.id
          ? [{ isActive: true }, { brandId: brand.id }]
          : [{ isActive: true }],
      },
      include: {
        brand: { select: { ownerId: true, name: true, policy: { select: { shippingRules: true } } } },
        fabricRuleBasis: true,
        rules: { orderBy: { priority: 'asc' } },
        versions: { orderBy: { version: 'desc' }, take: 1 },
      },
      orderBy: [{ isActive: 'desc' }, { updatedAt: 'desc' }],
    });

    if (!configuration) {
      throw new NotFoundException('Custom order configuration not found');
    }

    const isOwner = Boolean(
      authUserId && configuration.brand.ownerId === authUserId,
    );
    if (!isOwner) {
      if (!configuration.isActive || !resolveStoreCustomOrderCapabilities(configuration.brand.policy?.shippingRules).customOrdersAllowed) {
        throw new NotFoundException('Custom order configuration not found');
      }
      const publicOk = await this.isSourcePubliclyReadable(
        configuration.sourceType,
        configuration.sourceId,
      );
      if (!publicOk) {
        throw new NotFoundException('Custom order configuration not found');
      }
    }

    const points = await this.loadBuyerMeasurementPoints([configuration]);
    const normalizedConfiguration = this.withResolvedBuyerMeasurementContract(
      configuration,
      points,
    );

    return {
      statusCode: 200,
      message: 'Custom order configuration retrieved',
      data: this.projectStoreCapabilities(normalizedConfiguration, isOwner),
    };
  }

  async listVisibleConfigurations(
    authUserId: string | undefined,
    query: QueryVisibleCustomOrderConfigurationsDto,
  ) {
    const page = query.page ?? 1;
    const take = query.limit ?? 20;
    const ownerBrand = authUserId
      ? await this.prisma.brand.findUnique({
          where: { ownerId: authUserId },
          select: { id: true },
        })
      : null;

    const hasSourceScope = Boolean(query.sourceType && query.sourceId);
    const hasPartialSourceScope = Boolean(
      (query.sourceType && !query.sourceId) ||
        (!query.sourceType && query.sourceId),
    );
    if (hasPartialSourceScope) {
      throw new BadRequestException(
        'sourceType and sourceId must be provided together',
      );
    }

    if (!hasSourceScope && !query.brandId && !ownerBrand?.id) {
      throw new BadRequestException(
        'List requires sourceType+sourceId, brandId (as brand owner), or an authenticated brand session',
      );
    }

    if (query.brandId) {
      if (!ownerBrand?.id || ownerBrand.id !== query.brandId) {
        throw new BadRequestException(
          'Not authorized to list custom order configurations for this brand',
        );
      }
    }

    const scopedBrandId =
      query.brandId ?? (!hasSourceScope ? ownerBrand?.id : undefined);

    const where: Prisma.CustomOrderConfigurationWhereInput = {
      ...(hasSourceScope
        ? {
            sourceType: query.sourceType,
            sourceId: query.sourceId,
          }
        : {}),
      ...(scopedBrandId ? { brandId: scopedBrandId } : {}),
    };

    if (scopedBrandId && ownerBrand?.id === scopedBrandId) {
      if (query.isActive != null) {
        where.isActive = query.isActive;
      }
    } else {
      where.isActive = true;
    }

    const [items, total] = await this.prisma.$transaction([
      this.prisma.customOrderConfiguration.findMany({
        where,
        include: {
          brand: { select: { id: true, name: true, ownerId: true, policy: { select: { shippingRules: true } } } },
          fabricRuleBasis: true,
          rules: { orderBy: { priority: 'asc' } },
          versions: { orderBy: { version: 'desc' }, take: 1 },
        },
        orderBy: [{ isActive: 'desc' }, { updatedAt: 'desc' }],
        skip: (page - 1) * take,
        take,
      }),
      this.prisma.customOrderConfiguration.count({ where }),
    ]);

    const publicReadNeeded =
      hasSourceScope &&
      items.some(
        (item) =>
          item.isActive && (!authUserId || item.brand.ownerId !== authUserId),
      );
    const sourcePublic = publicReadNeeded
      ? await this.isSourcePubliclyReadable(query.sourceType!, query.sourceId!)
      : false;
    const visibleItems = items.filter(
      (item) =>
        (Boolean(authUserId) && item.brand.ownerId === authUserId) ||
        (item.isActive && sourcePublic && resolveStoreCustomOrderCapabilities(item.brand.policy?.shippingRules).customOrdersAllowed),
    );
    const points = await this.loadBuyerMeasurementPoints(visibleItems);
    const normalizedItems = visibleItems.map((item) =>
      this.projectStoreCapabilities(this.withResolvedBuyerMeasurementContract(item, points), Boolean(authUserId && item.brand.ownerId === authUserId)),
    );

    return {
      statusCode: 200,
      message: 'Custom order configurations retrieved',
      data: {
        items: normalizedItems,
        page,
        limit: take,
        total:
          scopedBrandId && ownerBrand?.id === scopedBrandId
            ? total
            : normalizedItems.length,
      },
    };
  }

  async createBasis(ownerUserId: string, dto: CreateCustomFabricRuleBasisDto) {
    const brand = await this.resolveBrand(ownerUserId);
    const measurementKeys = Array.from(
      new Set(dto.measurementKeys.map((key) => key.trim()).filter(Boolean)),
    );
    if (measurementKeys.length === 0) {
      throw new BadRequestException(
        'At least one measurement key is required for a fabric rule basis',
      );
    }

    const created = await this.prisma.customFabricRuleBasis.create({
      data: {
        label: dto.label.trim(),
        measurementKeys,
        brandId: brand.id,
        source: 'BRAND_FREEFORM',
        status: 'BRAND_ONLY',
      },
    });

    return {
      statusCode: 201,
      message: 'Custom fabric rule basis created',
      data: created,
    };
  }

  async listBases(
    authUserId: string | undefined,
    query: QueryCustomFabricRuleBasesDto,
  ) {
    let brandId: string | null = null;
    if (authUserId) {
      const brand = await this.prisma.brand.findUnique({
        where: { ownerId: authUserId },
        select: { id: true },
      });
      brandId = brand?.id ?? null;
    }

    const items = await this.prisma.customFabricRuleBasis.findMany({
      where:
        brandId && query.includeBrandOnly
          ? {
              OR: [
                { status: CustomFabricRuleBasisStatus.APPROVED_GLOBAL },
                { brandId },
              ],
            }
          : { status: CustomFabricRuleBasisStatus.APPROVED_GLOBAL },
      orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
    });

    return {
      statusCode: 200,
      message: 'Custom fabric rule bases retrieved',
      data: items,
    };
  }

  private projectStoreCapabilities<T extends { brand: { policy?: { shippingRules: unknown } | null }; rushEnabled: boolean }>(configuration: T, isOwner: boolean) {
    const { policy, ...publicBrand } = configuration.brand;
    const capabilities = resolveStoreCustomOrderCapabilities(policy?.shippingRules);
    return {
      ...configuration,
      brand: publicBrand,
      rushEnabled: configuration.rushEnabled && (isOwner || capabilities.rushAllowed),
    };
  }

  private async resolveBrand(ownerUserId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId: ownerUserId },
      select: { id: true },
    });

    if (!brand) {
      throw new NotFoundException('Brand profile not found');
    }

    return brand;
  }

  private async isSourcePubliclyReadable(
    sourceType: CustomOrderSourceType,
    sourceId: string,
  ): Promise<boolean> {
    if (sourceType === CustomOrderSourceType.PRODUCT) {
      const product = await this.prisma.product.findFirst({
        where: {
          id: sourceId,
          deletedAt: null,
          archivedAt: null,
          isActive: true,
          publicationStatus: 'PUBLISHED',
          OR: [{ publishAt: null }, { publishAt: { lte: new Date() } }],
        },
        select: { id: true },
      });
      return Boolean(product);
    }

    const collection = await this.prisma.collection.findFirst({
      where: {
        id: sourceId,
        domain: 'DESIGN',
        deletedAt: null,
        status: 'PUBLISHED',
        visibility: 'PUBLIC',
      },
      select: { id: true },
    });
    return Boolean(collection);
  }

  private async assertSourceOwnership(
    brandId: string,
    ownerUserId: string,
    sourceType: CustomOrderSourceType,
    sourceId: string,
  ) {
    if (sourceType === CustomOrderSourceType.PRODUCT) {
      const product = await this.prisma.product.findFirst({
        where: { id: sourceId, brandId },
        select: { id: true },
      });
      if (!product) {
        throw new BadRequestException(
          'Product source was not found for this brand',
        );
      }
      return;
    }

    const design = await this.prisma.collection.findFirst({
      where: {
        id: sourceId,
        ownerId: ownerUserId,
        domain: 'DESIGN',
      },
      select: { id: true },
    });

    if (!design) {
      throw new BadRequestException(
        'Design source was not found for this brand',
      );
    }
  }

  private normalizeBasisId(basisId: string | null | undefined) {
    const normalized = String(basisId ?? '').trim();
    return normalized.length > 0 ? normalized : null;
  }

  private buildHiddenBasisLabel(
    sourceType: CustomOrderSourceType,
    sourceTitle?: string | null,
  ) {
    const fallbackLabel =
      sourceType === CustomOrderSourceType.PRODUCT ? 'Product' : 'Design';
    const normalizedTitle = this.resolveConfigurationTitle(
      sourceTitle,
      fallbackLabel,
    );
    const label = `${normalizedTitle} fabric rules`.trim();
    return label.slice(0, 120);
  }

  private async resolveConfigurationBasisId(
    tx: Prisma.TransactionClient,
    brandId: string,
    sourceType: CustomOrderSourceType,
    sourceTitle: string | null | undefined,
    requestedBasisId: string | null | undefined,
    requiredMeasurementKeys: string[],
  ) {
    const normalizedBasisId = this.normalizeBasisId(requestedBasisId);
    if (normalizedBasisId) {
      await this.assertBasisAccessible(brandId, normalizedBasisId);
      return normalizedBasisId;
    }

    const measurementKeys = normalizeMeasurementKeyArray(
      requiredMeasurementKeys,
    );
    const createdBasis = await tx.customFabricRuleBasis.create({
      data: {
        label: this.buildHiddenBasisLabel(sourceType, sourceTitle),
        measurementKeys,
        brandId,
        source: 'BRAND_FREEFORM',
        status: 'BRAND_ONLY',
      },
      select: { id: true },
    });

    return createdBasis.id;
  }

  private async assertBasisAccessible(brandId: string, basisId: string) {
    const basis = await this.prisma.customFabricRuleBasis.findFirst({
      where: {
        id: basisId,
        OR: [
          { status: CustomFabricRuleBasisStatus.APPROVED_GLOBAL },
          { brandId },
        ],
      },
      select: { id: true },
    });

    if (!basis) {
      throw new BadRequestException(
        'Custom fabric rule basis is not accessible to this brand',
      );
    }
  }

  private async assertFreeformPointsAccessible(
    brandId: string,
    pointIds: string[],
  ) {
    if (!pointIds.length) {
      return;
    }

    const points = await this.prisma.measurementPoint.findMany({
      where: {
        id: { in: pointIds },
        OR: [
          {
            source: MeasurementPointSource.SYSTEM,
          },
          {
            source: MeasurementPointSource.BRAND_FREEFORM,
            brandId,
          },
        ],
      },
      select: { id: true },
    });

    if (points.length !== pointIds.length) {
      throw new BadRequestException(
        'One or more required freeform measurement points are not accessible',
      );
    }
  }

  private async assertWithinStoreLeadTime(
    brandId: string,
    productionLeadDays: number,
    capability?: { rushSelected: boolean },
  ) {
    const policy = await this.prisma.storePolicy.findUnique({
      where: { brandId },
      select: { shippingRules: true },
    });
    if (capability) assertStoreCustomOrderCapability(policy?.shippingRules, capability.rushSelected);
    const cap = resolveCustomOrderLeadTimeCap(policy?.shippingRules);
    if (!cap || productionLeadDays <= cap.maxDays) return;
    throw new BadRequestException({
      message: `Production timeline cannot exceed your store's custom-order lead time of ${cap.leadTime} days. Use ${cap.maxDays} days or fewer.`,
      field: 'productionLeadDays',
      code: 'PRODUCTION_LEAD_EXCEEDS_STORE_LEAD_TIME',
      maxDays: cap.maxDays,
      leadTime: cap.leadTime,
    });
  }

  private validateConfigurationGuardrails(
    dto: Pick<
      CreateCustomOrderConfigurationDto,
      | 'rushEnabled'
      | 'rushFee'
      | 'rushProductionLeadDays'
      | 'productionLeadDays'
      | 'deliveryMinDays'
      | 'deliveryMaxDays'
      | 'baseProductionCharge'
      | 'fabricCostPerYard'
      | 'averageBaseYards'
      | 'sizeExtraYards'
    >,
    rules: Array<{ outputYards: string }> = [],
  ) {
    if (
      dto.deliveryMinDays < 1 ||
      dto.deliveryMinDays > 7 ||
      dto.deliveryMaxDays < 1 ||
      dto.deliveryMaxDays > 7
    ) {
      throw new BadRequestException({
        message: 'Delivery days must be between 1 and 7',
        field:
          dto.deliveryMaxDays < 1 || dto.deliveryMaxDays > 7
            ? 'deliveryMaxDays'
            : 'deliveryMinDays',
        code: 'DELIVERY_RANGE_INVALID',
      });
    }
    if (dto.deliveryMinDays > dto.deliveryMaxDays) {
      throw new BadRequestException({
        message: 'Delivery minimum days cannot exceed delivery maximum days',
        field: 'deliveryMaxDays',
        code: 'DELIVERY_RANGE_INVALID',
      });
    }

    if (Number(dto.baseProductionCharge) <= 0) {
      throw new BadRequestException(
        'Base production charge must be greater than zero',
      );
    }
    if (Number(dto.fabricCostPerYard) < 0) {
      throw new BadRequestException('Fabric cost per yard cannot be negative');
    }
    if (dto.productionLeadDays < 1 || dto.productionLeadDays > 7) {
      throw new BadRequestException({
        message: 'Production lead days must be between 1 and 7',
        field: 'productionLeadDays',
        code: 'PRODUCTION_LEAD_INVALID',
      });
    }

    if (dto.averageBaseYards != null && Number(dto.averageBaseYards) <= 0) {
      throw new BadRequestException(
        'Average base yards must be greater than zero',
      );
    }

    if (Array.isArray(dto.sizeExtraYards)) {
      const seen = new Set<string>();
      for (const row of dto.sizeExtraYards) {
        const sizeLabel = String((row as any).sizeLabel ?? '')
          .trim()
          .toUpperCase();
        const extraYards = Number((row as any).extraYards);
        if (!sizeLabel) {
          throw new BadRequestException(
            'Each size extra-yard row requires a size label',
          );
        }
        if (!Number.isFinite(extraYards) || extraYards < 0) {
          throw new BadRequestException(
            'Each size extra-yard value must be zero or greater',
          );
        }
        if (seen.has(sizeLabel)) {
          throw new BadRequestException(
            `Duplicate size extra-yard row for ${sizeLabel}`,
          );
        }
        seen.add(sizeLabel);
      }
    }

    if (!dto.rushEnabled) {
      return;
    }

    if (!dto.rushFee || Number(dto.rushFee) <= 0) {
      throw new BadRequestException({
        message: 'Rush-enabled configurations must define a positive rush fee',
        field: 'rushFee',
        code: 'RUSH_FEE_REQUIRED',
      });
    }

    const maxOutputYards = rules.reduce((currentMax, rule) => {
      const yards = Number(rule.outputYards);
      return Number.isFinite(yards) ? Math.max(currentMax, yards) : currentMax;
    }, 0);
    const estimatedPreDeliverySubtotal =
      Number(dto.baseProductionCharge) +
      maxOutputYards * Number(dto.fabricCostPerYard);
    if (
      estimatedPreDeliverySubtotal > 0 &&
      Number(dto.rushFee) > estimatedPreDeliverySubtotal * 0.7
    ) {
      throw new BadRequestException({
        message:
          'Rush fee cannot exceed 70% of the estimated outfit subtotal before delivery',
        field: 'rushFee',
        code: 'RUSH_FEE_CAP_EXCEEDED',
      });
    }

    if (
      !dto.rushProductionLeadDays ||
      dto.rushProductionLeadDays < 1 ||
      dto.rushProductionLeadDays > 3
    ) {
      throw new BadRequestException({
        message: 'Rush production lead days must be between 1 and 3 (max 72h)',
        field: 'rushProductionLeadDays',
        code: 'RUSH_LEAD_INVALID',
      });
    }
    if (dto.rushProductionLeadDays >= dto.productionLeadDays) {
      throw new BadRequestException({
        message:
          'Rush production lead time must be shorter than standard production lead time',
        field: 'rushProductionLeadDays',
        code: 'RUSH_LEAD_NOT_SHORTER',
      });
    }
  }

  private async resolveSourceTitleSafe(
    sourceType: CustomOrderSourceType,
    sourceId: string,
  ): Promise<string | null> {
    try {
      if (sourceType === CustomOrderSourceType.PRODUCT) {
        const product = await this.prisma.product.findUnique({
          where: { id: sourceId },
          select: { name: true },
        });
        return product?.name ?? null;
      }
      const collection = await this.prisma.collection.findUnique({
        where: { id: sourceId },
        select: { title: true },
      });
      return collection?.title ?? null;
    } catch {
      return null;
    }
  }

  private resolveConfigurationTitle(
    inputTitle?: string | null,
    fallbackTitle?: string | null,
  ): string {
    const isGenericTitle = (val: string) =>
      val === 'Custom order configuration' ||
      val === 'costum order confirguration' ||
      val === 'Custom order item';

    const normalizedInput =
      typeof inputTitle === 'string' ? inputTitle.trim() : '';
    if (normalizedInput.length > 0 && !isGenericTitle(normalizedInput)) {
      return normalizedInput;
    }

    const normalizedFallback =
      typeof fallbackTitle === 'string' ? fallbackTitle.trim() : '';
    if (normalizedFallback.length > 0 && !isGenericTitle(normalizedFallback)) {
      return normalizedFallback;
    }

    return 'Custom order';
  }

  private buildConfigurationSnapshot(
    configuration: {
      id: string;
      brandId: string;
      sourceType: CustomOrderSourceType;
      sourceId: string;
      title: string;
      buyerInstructionText: string | null;
      requiredMeasurementKeys: string[];
      requiredFreeformPointIds: string[];
      fabricRuleBasisId: string;
      baseProductionCharge: Prisma.Decimal;
      fabricCostPerYard: Prisma.Decimal;
      rushEnabled: boolean;
      rushFee: Prisma.Decimal | null;
      rushProductionLeadDays: number | null;
      productionLeadDays: number;
      deliveryMinDays: number;
      deliveryMaxDays: number;
      deliveryScope: string;
      revisionPolicy: string;
      returnPolicy: string;
      defectPolicy: string;
      fabricSourcingMode: string;
      notes: string | null;
    },
    normalizedRules: ReturnType<
      CustomOrderPricingService['validateConfigurationRules']
    >,
  ): Prisma.InputJsonValue {
    return {
      id: configuration.id,
      brandId: configuration.brandId,
      sourceType: configuration.sourceType,
      sourceId: configuration.sourceId,
      title: configuration.title,
      buyerInstructionText: configuration.buyerInstructionText,
      requiredMeasurementKeys: configuration.requiredMeasurementKeys,
      requiredFreeformPointIds: configuration.requiredFreeformPointIds,
      fabricRuleBasisId: configuration.fabricRuleBasisId,
      baseProductionCharge: String(configuration.baseProductionCharge),
      fabricCostPerYard: String(configuration.fabricCostPerYard),
      rushEnabled: configuration.rushEnabled,
      rushFee: configuration.rushFee ? String(configuration.rushFee) : null,
      rushProductionLeadDays: configuration.rushProductionLeadDays,
      productionLeadDays: configuration.productionLeadDays,
      deliveryMinDays: configuration.deliveryMinDays,
      deliveryMaxDays: configuration.deliveryMaxDays,
      deliveryScope: configuration.deliveryScope,
      revisionPolicy: configuration.revisionPolicy,
      returnPolicy: configuration.returnPolicy,
      defectPolicy: configuration.defectPolicy,
      fabricSourcingMode: configuration.fabricSourcingMode,
      notes: configuration.notes,
      rules: normalizedRules.map((rule) => ({
        priority: rule.priority,
        isFallback: rule.isFallback,
        outputYards: rule.outputYards.toFixed(2),
        conditions: rule.conditions,
      })),
    } as unknown as Prisma.InputJsonValue;
  }

  private readExistingYardProfile(notes: string | null) {
    const header = /^YARD_PROFILE:([^\r\n]*)/i.exec(notes ?? '')?.[1];
    if (!header) return null;
    try {
      const parsed = JSON.parse(header) as {
        averageBaseYards?: unknown;
        sizeExtraYards?: Array<{ sizeLabel?: unknown; extraYards?: unknown }>;
      } | null;
      if (!parsed || typeof parsed !== 'object') return null;
      const average = parsed.averageBaseYards;
      return {
        averageBaseYards:
          typeof average === 'number' && Number.isFinite(average) && average > 0 ? average : undefined,
        sizeExtraYards: Array.isArray(parsed.sizeExtraYards)
          ? parsed.sizeExtraYards.flatMap((row) => {
              const sizeLabel = typeof row?.sizeLabel === 'string' ? row.sizeLabel.trim() : '';
              const extraYards = row?.extraYards;
              return sizeLabel && typeof extraYards === 'number' && Number.isFinite(extraYards) && extraYards >= 0
                ? [{ sizeLabel, extraYards }]
                : [];
            })
          : undefined,
      };
    } catch {
      return null;
    }
  }

  private composeConfigurationNotes(
    notes: string | null | undefined,
    averageBaseYards?: number,
    sizeExtraYards?:
      | CustomOrderConfigurationSizeExtraYardDto[]
      | Array<{ sizeLabel: string; extraYards: number }>,
  ) {
    const plainNotes = String(notes ?? '')
      .replace(/^YARD_PROFILE:[^\n]*(\n\n)?/i, '')
      .trim();
    const normalizedExtraRows = Array.isArray(sizeExtraYards)
      ? sizeExtraYards
          .map((row) => ({
            sizeLabel: String((row as any).sizeLabel ?? '').trim(),
            extraYards: Number((row as any).extraYards),
          }))
          .filter(
            (row) =>
              row.sizeLabel.length > 0 &&
              Number.isFinite(row.extraYards) &&
              row.extraYards >= 0,
          )
      : [];

    if (averageBaseYards == null && normalizedExtraRows.length === 0) {
      return plainNotes || null;
    }

    const profileJson = JSON.stringify({
      averageBaseYards:
        averageBaseYards == null ? null : Number(averageBaseYards),
      sizeExtraYards: normalizedExtraRows,
    });

    return plainNotes
      ? `YARD_PROFILE:${profileJson}\n\n${plainNotes}`
      : `YARD_PROFILE:${profileJson}`;
  }

  private async enableSourceCustomOrdering(
    tx: Prisma.TransactionClient,
    sourceType: CustomOrderSourceType,
    sourceId: string,
  ) {
    if (sourceType === CustomOrderSourceType.PRODUCT) {
      await tx.product.update({
        where: { id: sourceId },
        data: { customOrderEnabled: true },
      });
      return;
    }

    await tx.collection.update({
      where: { id: sourceId },
      data: { customOrderEnabled: true },
    });
  }

  private normalizeMeasurementKeyList(keys: string[] | null | undefined) {
    return normalizeMeasurementKeyArray(keys);
  }

  private normalizeIdList(ids: string[] | null | undefined) {
    return normalizeIdArray(ids);
  }

  private normalizeMeasurementDisplayLabel(
    rawLabel: string | null | undefined,
  ) {
    return String(rawLabel ?? '')
      .trim()
      .replace(/^BRAND[_\-\s]+[^_\-\s]+[_\-\s]+/i, '')
      .replace(/^(MEN|WOMEN|WOMAN|UNISEX)[_\-\s]+/i, '')
      .replace(/[_\-\s]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private async loadBuyerMeasurementPoints(
    configurations: MeasurementContractConfiguration[],
  ) {
    const pointIds = Array.from(
      new Set(
        configurations.flatMap((configuration) =>
          this.normalizeIdList(configuration.requiredFreeformPointIds),
        ),
      ),
    );
    const brandIds = Array.from(
      new Set(configurations.map((configuration) => configuration.brandId)),
    );
    const points = new Map<string, BuyerMeasurementPoint>();
    for (let offset = 0; offset < pointIds.length; offset += 500) {
      const batch = await this.prisma.measurementPoint.findMany({
        where: {
          id: { in: pointIds.slice(offset, offset + 500) },
          OR: [
            { source: MeasurementPointSource.SYSTEM },
            {
              source: MeasurementPointSource.BRAND_FREEFORM,
              brandId: { in: brandIds },
            },
          ],
        },
        select: BUYER_MEASUREMENT_POINT_SELECT,
      });
      for (const point of batch) points.set(point.id, point);
    }
    return points;
  }

  private withResolvedBuyerMeasurementContract<
    T extends MeasurementContractConfiguration,
  >(configuration: T, pointById: ReadonlyMap<string, BuyerMeasurementPoint>) {
    const requiredMeasurementKeys = this.normalizeMeasurementKeyList(
      configuration.requiredMeasurementKeys,
    );
    const requiredFreeformPointIds = this.normalizeIdList(
      configuration.requiredFreeformPointIds,
    );

    if (!requiredFreeformPointIds.length) {
      return {
        ...configuration,
        requiredMeasurementKeys,
        requiredFreeformPointIds,
        resolvedRequiredMeasurementKeys: requiredMeasurementKeys,
        requiredMeasurementPoints: [],
      };
    }

    const orderedPoints = requiredFreeformPointIds
      .map((id) => pointById.get(id))
      .filter(
        (point): point is BuyerMeasurementPoint =>
          Boolean(point) &&
          (point!.source === MeasurementPointSource.SYSTEM ||
            (point!.source === MeasurementPointSource.BRAND_FREEFORM &&
              point!.brandId === configuration.brandId)),
      );

    return {
      ...configuration,
      requiredMeasurementKeys,
      requiredFreeformPointIds,
      resolvedRequiredMeasurementKeys: this.normalizeMeasurementKeyList([
        ...requiredMeasurementKeys,
        ...orderedPoints.map((point) => point.key),
      ]),
      requiredMeasurementPoints: orderedPoints.map((point) => ({
        id: point.id,
        key: point.key,
        label: this.normalizeMeasurementDisplayLabel(point.label),
        description: point.description,
        minValueCm: point.minValueCm == null ? null : Number(point.minValueCm),
        maxValueCm: point.maxValueCm == null ? null : Number(point.maxValueCm),
      })),
    };
  }

  private async deactivateSiblingConfigurations(
    tx: Prisma.TransactionClient,
    sourceType: CustomOrderSourceType,
    sourceId: string,
    keepConfigurationId?: string,
  ) {
    await tx.customOrderConfiguration.updateMany({
      where: {
        sourceType,
        sourceId,
        ...(keepConfigurationId ? { id: { not: keepConfigurationId } } : {}),
        isActive: true,
      },
      data: { isActive: false },
    });
  }
}
