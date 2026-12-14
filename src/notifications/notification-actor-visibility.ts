import { Role } from '@prisma/client';

const STAFF_ROLES = new Set<string>([Role.SuperAdmin, Role.Admin]);

export const isStaffActor = (actor: unknown): boolean => {
  if (!actor || typeof actor !== 'object') return false;
  const role = (actor as { role?: unknown }).role;
  return typeof role === 'string' && STAFF_ROLES.has(role);
};

export const presentableNotificationActor = <T>(actor: T): T | null =>
  isStaffActor(actor) ? null : actor;

export const withPresentableActor = <T extends { actor?: unknown }>(
  notification: T,
): T => {
  if (!notification || !isStaffActor(notification.actor)) return notification;
  return { ...notification, actor: null };
};
