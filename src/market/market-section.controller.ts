import {
  BadRequestException,
  Controller,
  Get,
  Header,
  NotFoundException,
  Optional,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsPublic } from 'src/auth/decorator/is-public.decorator';
import { OptionalJwtAuthGuard } from 'src/auth/guard/optional-jwt-auth.guard';
import { MarketPipelineService } from './pipeline/market-pipeline.service';
import { defaultPipelineSpecs } from './pipeline/market-pipeline.defaults';
import { marketActivationState } from './intelligence/market-intelligence.contracts';
import { MarketFlagsService } from './market-flags.service';
import { legacyPipelineSection } from './market-pipeline-facade';
import { MarketCatalogViewer } from './catalog/market-catalog-scope';
import { requestAbortScope } from './market-page.controller';

/**
 * See All for one server-composed section. The server-composed Market is the
 * only Market (owner, 30 Nov 2026): the retired section builder and its
 * preview list are gone, so a key the pipeline does not compose answers 404
 * and a cursor from the retired reader answers 400.
 */
@ApiTags('market')
@IsPublic()
@UseGuards(OptionalJwtAuthGuard)
@Controller('market')
export class MarketSectionController {
  constructor(
    @Optional() private readonly pipeline?: MarketPipelineService,
    @Optional() private readonly flags?: MarketFlagsService,
  ) {}

  private viewer(req: any, anonymous?: string): MarketCatalogViewer {
    if (anonymous !== undefined && !/^[A-Za-z0-9_-]{16,128}$/.test(anonymous))
      throw new BadRequestException({
        code: 'INVALID_FILTER',
        message: 'Use a valid Market session.',
      });
    const id = req?.user?.id ?? req?.user?.sub;
    return id
      ? { userId: id }
      : anonymous
        ? { anonymousSessionId: anonymous }
        : {};
  }

  /** Default and ACTIVE published keys the pipeline composes. */
  private async known(key: string): Promise<boolean> {
    const activation = marketActivationState();
    // Personal and regional rails are composed only once their activation is on.
    if (
      key === 'explore-market' ||
      defaultPipelineSpecs().some(
        (spec) =>
          spec.key === key &&
          (activation.personal ||
            (spec.template !== 'RECENTLY_VIEWED' &&
              spec.template !== 'FOLLOWED_BRANDS')) &&
          (activation.regional || spec.template !== 'REGIONAL_POPULAR'),
      )
    )
      return true;
    return !!this.pipeline && (await this.pipeline.isPublishedSection(key));
  }

  @Get('sections/:key')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Get one market section with bounded pagination' })
  async getSectionDetail(
    @Param('key') key: string,
    @Query('cursor') cursor?: string,
    @Query('anonymousSessionId') anonymousSessionId?: string,
    @Req() req?: any,
  ) {
    if (
      !this.flags?.isEnabled('SEE_ALL') ||
      !this.pipeline ||
      !req?.originalUrl
    )
      throw new NotFoundException();
    // Retired reader cursors (an offset or a row id) never carry a signature.
    if (cursor && !cursor.includes('.'))
      throw new BadRequestException({
        code: 'INVALID_CURSOR',
        message: 'Refresh this list to continue.',
      });
    if (!(await this.known(key))) throw new NotFoundException();
    const query = new URL(req.originalUrl, 'https://market.invalid')
      .searchParams;
    if (query.getAll('anonymousSessionId').length > 1)
      throw new BadRequestException({
        code: 'INVALID_FILTER',
        message: 'Do not repeat Market controls.',
      });
    query.delete('anonymousSessionId');
    const viewer = this.viewer(req, anonymousSessionId);
    const scope = requestAbortScope(req);
    let result: Awaited<ReturnType<MarketPipelineService['getSection']>>;
    try {
      result = await this.pipeline.getSection({
        key,
        viewer,
        query,
        signal: scope.signal,
      });
    } finally {
      scope.dispose();
    }
    // Looks, designers, Runway and category lists keep their own order.
    if (result.kind !== 'catalogue')
      throw new BadRequestException({
        code: 'UNSUPPORTED_SORT',
        message: 'This list keeps its own order.',
      });
    return {
      generatedAt: result.data.meta?.asOf ?? new Date().toISOString(),
      section: legacyPipelineSection(
        { ...result.section, items: result.data.items },
        result.data.pagination,
      ),
      availableSorts: result.data.availableSorts,
      appliedFilters: result.data.appliedFilters,
      sort: result.data.sort,
      meta: result.data.meta,
      ...('facets' in result.data ? { facets: result.data.facets } : {}),
    };
  }
}
