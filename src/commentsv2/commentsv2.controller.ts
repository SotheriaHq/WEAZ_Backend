import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { OptionalJwtAuthGuard } from 'src/auth/guard/optional-jwt-auth.guard';
import { CommentsV2Service } from './commentsv2.service';
import { CreateCommentV2Dto, ListQueryDto } from './dto';

// Versioned routes under /api/v1
@Controller('api/v1')
export class CommentsV2Controller {
  constructor(private readonly service: CommentsV2Service) {}

  // Create comment for POST
  @UseGuards(JwtAuthGuard)
  @Post('posts/:postId/comments')
  createForPost(
    @Param('postId') postId: string,
    @Body() dto: CreateCommentV2Dto,
    @Req() req: any,
  ) {
    return this.service.createForTarget('POST', postId, req.user.id, dto);
  }

  // Create comment for COLLECTION
  @UseGuards(JwtAuthGuard)
  @Post('collections/:collectionId/comments')
  createForCollection(
    @Param('collectionId') collectionId: string,
    @Body() dto: CreateCommentV2Dto,
    @Req() req: any,
  ) {
    return this.service.createForTarget(
      'COLLECTION',
      collectionId,
      req.user.id,
      dto,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post('designs/:designId/comments')
  createForDesign(
    @Param('designId') designId: string,
    @Body() dto: CreateCommentV2Dto,
    @Req() req: any,
  ) {
    return this.service.createForTarget('DESIGN', designId, req.user.id, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post('products/:productId/comments')
  createForProduct(
    @Param('productId') productId: string,
    @Body() dto: CreateCommentV2Dto,
    @Req() req: any,
  ) {
    return this.service.createForTarget('PRODUCT', productId, req.user.id, dto);
  }

  // Create comment for COLLECTION_MEDIA
  @UseGuards(JwtAuthGuard)
  @Post('collections/media/:mediaId/comments')
  createForMedia(
    @Param('mediaId') mediaId: string,
    @Body() dto: CreateCommentV2Dto,
    @Req() req: any,
  ) {
    return this.service.createForTarget(
      'COLLECTION_MEDIA',
      mediaId,
      req.user.id,
      dto,
    );
  }

  // List comments for a target (top-level only; preload latest 2 replies).
  // Optional auth: anonymous visitors read threads; a signed-in viewer also gets
  // their own like/ownership state through the `req.user?.id` passed below.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('posts/:postId/comments')
  listForPost(
    @Param('postId') postId: string,
    @Query() q: ListQueryDto,
    @Req() req: any,
  ) {
    return this.service.listForTarget('POST', postId, req.user?.id, q);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('collections/:collectionId/comments')
  listForCollection(
    @Param('collectionId') id: string,
    @Query() q: ListQueryDto,
    @Req() req: any,
  ) {
    return this.service.listForTarget('COLLECTION', id, req.user?.id, q);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('designs/:designId/comments')
  listForDesign(
    @Param('designId') id: string,
    @Query() q: ListQueryDto,
    @Req() req: any,
  ) {
    return this.service.listForTarget('DESIGN', id, req.user?.id, q);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('products/:productId/comments')
  listForProduct(
    @Param('productId') id: string,
    @Query() q: ListQueryDto,
    @Req() req: any,
  ) {
    return this.service.listForTarget('PRODUCT', id, req.user?.id, q);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('collections/media/:mediaId/comments')
  listForMedia(
    @Param('mediaId') id: string,
    @Query() q: ListQueryDto,
    @Req() req: any,
  ) {
    return this.service.listForTarget('COLLECTION_MEDIA', id, req.user?.id, q);
  }

  // Replies
  @UseGuards(OptionalJwtAuthGuard)
  @Get('comments/:id/replies')
  getReplies(
    @Param('id') id: string,
    @Query() q: ListQueryDto,
    @Req() req: any,
  ) {
    return this.service.getReplies(id, req.user?.id, q);
  }

  // Unified comments for a collection: includes COLLECTION and all COLLECTION_MEDIA under it
  @UseGuards(OptionalJwtAuthGuard)
  @Get('collections/:collectionId/comments-unified')
  listUnifiedForCollection(
    @Param('collectionId') collectionId: string,
    @Query() q: ListQueryDto,
    @Req() req: any,
  ) {
    return this.service.listUnifiedForCollection(collectionId, req.user?.id, q);
  }

  // Thread toggle
  @UseGuards(JwtAuthGuard)
  @Post('comments/:id/thread')
  toggleThread(@Param('id') id: string, @Req() req: any) {
    const clientEventId =
      typeof req.headers['x-client-event-id'] === 'string'
        ? req.headers['x-client-event-id']
        : undefined;
    return this.service.toggleThread(id, req.user.id, clientEventId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('comments/:id/is-threaded')
  isThreaded(@Param('id') id: string, @Req() req: any) {
    return this.service.isThreaded(id, req.user.id);
  }

  // Delete (soft)
  @UseGuards(JwtAuthGuard)
  @Delete('comments/:id')
  remove(@Param('id') id: string, @Req() req: any) {
    return this.service.softDelete(id, req.user.id);
  }

  // Stats — aggregate counts only; hidden when the commented content is hidden.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('comments/:id/stats')
  stats(@Param('id') id: string, @Req() req: any) {
    return this.service.getStats(id, req.user?.id);
  }
}
