import { Controller, Get, Header, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { IsPublic } from '../auth/decorator/is-public.decorator';
import { Throttle } from '@nestjs/throttler';
import { SeoService } from './seo.service';
import { PrismaService } from '../prisma/prisma.service';
import { resolveCanonicalRedirect } from './seo-canonical-redirect';

export const BOT_HTML_CONTENT_SECURITY_POLICY =
  "default-src 'none'; img-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

@IsPublic()
@Controller('public/seo')
export class SeoController {
  constructor(
    private readonly seoService: SeoService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('resolve')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 180, ttl: 60000 } })
  async resolvePageMeta(@Query('path') path?: string) {
    return this.seoService.resolvePageMeta(path ?? '/');
  }

  @Get('canonical-redirect')
  @Throttle({ default: { limit: 180, ttl: 60000 } })
  async canonicalRedirect(@Query('path') path: string | undefined, @Res() res: Response) {
    // Product visibility can be withdrawn after a prior public redirect.
    res.setHeader('Cache-Control', 'no-store');
    const redirect = await resolveCanonicalRedirect(this.prisma, path ?? '/');
    if (!redirect) {
      return res.status(204).send();
    }
    return res.redirect(redirect.statusCode, redirect.location);
  }

  @Get('bot-html')
  @Throttle({ default: { limit: 180, ttl: 60000 } })
  @Header('Content-Type', 'text/html; charset=utf-8')
  async renderBotHtml(@Query('path') path: string | undefined, @Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    const meta = await this.seoService.resolvePageMeta(path ?? '/');
    res.setHeader('Content-Security-Policy', BOT_HTML_CONTENT_SECURITY_POLICY);
    res.status(meta.httpStatus).type('html').send(this.seoService.buildBotHtml(meta));
  }

  @Get('robots.txt')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Content-Type', 'text/plain; charset=utf-8')
  renderRobotsTxt(@Res() res: Response) {
    res.status(200).type('text/plain').send(this.seoService.buildRobotsTxt());
  }

  @Get('sitemap.xml')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Header('Content-Type', 'application/xml; charset=utf-8')
  async renderSitemapXml(@Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    const xml = await this.seoService.buildSitemapXml();
    res.status(200).type('application/xml').send(xml);
  }
}