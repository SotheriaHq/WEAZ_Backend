import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MessageThreadStatus } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import {
  BRAND_PERMISSIONS,
  BrandPermissionCode,
} from 'src/brands/permissions/brand-permissions';
import { MessagingPolicyService } from './messaging-policy.service';

@Injectable()
export class MessagingAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly brandPermissionService: BrandPermissionService,
    private readonly policy: MessagingPolicyService,
  ) {}

  async resolveThreadBrandId(threadId: string): Promise<string | null> {
    const thread = await this.prisma.messageThread.findUnique({
      where: { id: threadId },
      select: {
        brandId: true,
        order: { select: { brandId: true } },
        customOrder: { select: { brandId: true } },
      },
    });
    if (!thread) {
      throw new NotFoundException('Message thread not found');
    }
    return (
      thread.brandId ??
      thread.order?.brandId ??
      thread.customOrder?.brandId ??
      null
    );
  }

  async assertThreadParticipantRead(
    userId: string,
    threadId: string,
  ): Promise<void> {
    const participant = await this.prisma.messageThreadParticipant.findUnique({
      where: { threadId_userId: { threadId, userId } },
      select: { id: true, role: true },
    });
    await this.assertCanReadThread(userId, threadId);
  }

  async assertThreadBrandRead(userId: string, threadId: string): Promise<void> {
    await this.assertThreadBrandPermission(userId, threadId, BRAND_PERMISSIONS.MESSAGES_READ);
  }

  async assertThreadBrandReply(userId: string, threadId: string): Promise<void> {
    await this.assertThreadBrandPermission(userId, threadId, BRAND_PERMISSIONS.MESSAGES_REPLY);
  }

  private async assertThreadBrandPermission(userId: string, threadId: string, permission: BrandPermissionCode): Promise<void> {
    const thread = await this.prisma.messageThread.findUnique({ where: { id: threadId }, select: { brandId: true, brandAId: true, brandBId: true, order: { select: { brandId: true } }, customOrder: { select: { brandId: true } } } });
    const ids = [...new Set([thread?.brandId, thread?.brandAId, thread?.brandBId, thread?.order?.brandId, thread?.customOrder?.brandId].filter(Boolean))] as string[];
    for (const id of ids) {
      try { await this.brandPermissionService.assertPermission(userId, id, permission); return; } catch (error) { if (!(error instanceof ForbiddenException)) throw error; }
    }
    throw new ForbiddenException('Thread access denied');
  }

  async assertBrandRead(
    userId: string,
    brandIdOrOwnerId: string,
  ): Promise<void> {
    await this.brandPermissionService.assertPermission(
      userId,
      brandIdOrOwnerId,
      BRAND_PERMISSIONS.MESSAGES_READ,
    );
  }

  async assertBrandReply(
    userId: string,
    brandIdOrOwnerId: string,
  ): Promise<void> {
    await this.brandPermissionService.assertPermission(
      userId,
      brandIdOrOwnerId,
      BRAND_PERMISSIONS.MESSAGES_REPLY,
    );
  }

  async assertCanReadThread(userId: string, threadId: string): Promise<void> {
    if (await this.hasDirectParticipant(userId, threadId)) {
      return;
    }
    await this.assertThreadBrandRead(userId, threadId);
  }

  async assertCanSendMessage(userId: string, threadId: string): Promise<void> {
    const thread = await this.prisma.messageThread.findUnique({
      where: { id: threadId },
      select: { status: true },
    });
    if (!thread) {
      throw new NotFoundException('Message thread not found');
    }
    if (await this.hasDirectParticipant(userId, threadId, 'messaging.moderate')) {
      this.policy.assertCanSend(thread.status);
      return;
    }
    await this.assertThreadBrandReply(userId, threadId);
    this.policy.assertCanSend(thread.status);
  }

  async canReadThread(userId: string, threadId: string): Promise<boolean> {
    try {
      await this.assertCanReadThread(userId, threadId);
      return true;
    } catch {
      return false;
    }
  }

  async canSendMessage(userId: string, threadId: string): Promise<boolean> {
    try {
      await this.assertCanSendMessage(userId, threadId);
      return true;
    } catch {
      return false;
    }
  }

  async getBrandIdsWithPermission(
    userId: string,
    permission: BrandPermissionCode,
  ): Promise<string[]> {
    return this.brandPermissionService.getBrandIdsWithPermission(userId, permission);
  }

  async resolveActorThreadRole(userId: string, threadId: string) {
    const participant = await this.prisma.messageThreadParticipant.findUnique({
      where: { threadId_userId: { threadId, userId } },
      select: { role: true },
    });
    if (participant) {
      return participant.role;
    }
    if (await this.canSendMessage(userId, threadId)) {
      return 'BRAND_OWNER' as const;
    }
    throw new ForbiddenException('Thread access denied');
  }

  private async hasDirectParticipant(
    userId: string,
    threadId: string,
    adminPermission = 'messaging.read',
  ): Promise<boolean> {
    const participant = await this.prisma.messageThreadParticipant.findUnique({
      where: { threadId_userId: { threadId, userId } },
      select: { id: true, role: true },
    });
    if (!participant) return false;
    if (participant.role === 'BUYER') return true;
    if (participant.role === 'ADMIN') {
      const actor = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true, status: true, adminPermissionGrants: { select: { permissionCode: true } } } });
      return actor?.status === 'ACTIVE' && (actor.role === 'SuperAdmin' || (actor.role === 'Admin' && actor.adminPermissionGrants.some(grant => grant.permissionCode === adminPermission)));
    }
    return false;
  }

  assertThreadWritable(status: MessageThreadStatus): void {
    this.policy.assertCanSend(status);
  }
}
