import { resolveDisplayName, type DisplayNameSource } from 'src/common/display-name.helper';
import { resolveProfileImage, type UserProfileSource } from 'src/common/user-profile-source.helper';

type Actor = NonNullable<DisplayNameSource> & {
  brand?: { name?: string | null; logo?: string | null } | null;
  userProfile?: { firstName?: string | null; lastName?: string | null; showUsername?: boolean | null } | null;
};

const brandActor = (actor: Actor, role?: string | null) =>
  Boolean(actor.brand) || actor.type === 'BRAND' || role === 'BRAND_OWNER';

export function publicMessagingName(actor: Actor | null | undefined, fallback: string, role?: string | null): string {
  if (!actor) return fallback;
  if (brandActor(actor, role)) return actor.brand?.name?.trim() || 'Brand';
  return resolveDisplayName({ ...actor, username: actor.userProfile?.showUsername === false ? null : actor.username }, fallback);
}

export function publicMessagingParticipant(actor: Actor | null | undefined, role?: string | null) {
  if (!actor) return null;
  const isBrand = brandActor(actor, role);
  return {
    id: actor.id,
    username: (isBrand ? Boolean(actor.brand) && actor.userProfile?.showUsername === true : actor.userProfile?.showUsername !== false) ? actor.username ?? null : null,
    isBrand,
    brandLogo: isBrand ? actor.brand?.logo?.trim() || null : null,
    firstName: isBrand ? '' : (actor.userProfile?.firstName ?? ''),
    lastName: isBrand ? '' : (actor.userProfile?.lastName ?? ''),
    displayName: publicMessagingName(actor, 'Participant', role),
    profileImage: isBrand ? actor.brand?.logo?.trim() || null : resolveProfileImage(actor as UserProfileSource).url,
  };
}

export function messageNotificationCopy(actor: Actor | null | undefined, role?: string | null): string {
  if (!actor) return 'You have a new message.';
  const handle = (actor.userProfile?.showUsername ?? true) ? actor.username?.trim() : '';
  const sender = brandActor(actor, role) ? publicMessagingName(actor, 'Brand', role) : handle ? `@${handle}` : null;
  return sender ? `New message from ${sender}.` : 'You have a new message.';
}
