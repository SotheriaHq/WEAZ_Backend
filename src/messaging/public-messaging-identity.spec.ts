import { MessagingQueryService } from './messaging-query.service';
import { messageNotificationCopy, publicMessagingName, publicMessagingParticipant } from './public-messaging-identity';

const privateOwner = {
  id: 'brand-owner',
  type: 'BRAND',
  username: 'private-handle',
  userProfile: { firstName: 'Private', lastName: 'Owner', showUsername: false },
  brand: { name: 'Public Atelier', logo: 'brand-mark' },
};

describe('public messaging identity', () => {
  it('uses the brand name and image without the owner identity', () => {
    expect(publicMessagingParticipant(privateOwner, 'BRAND_OWNER')).toEqual({
      id: 'brand-owner', username: null, firstName: '', lastName: '',
      displayName: 'Public Atelier', profileImage: 'brand-mark', isBrand: true, brandLogo: 'brand-mark',
    });
    expect(messageNotificationCopy(privateOwner, 'BRAND_OWNER')).toBe('New message from Public Atelier.');
  });

  it('uses a neutral brand label when the brand has no declared name', () => {
    expect(publicMessagingName({ ...privateOwner, brand: null }, 'User', 'BRAND_OWNER')).toBe('Brand');
  });

  it('preserves shopper conversation labels, but previews only an enabled handle', () => {
    const shopper = { username: 'public-shopper', type: 'REGULAR', userProfile: { firstName: 'Shopper', showUsername: true } };
    expect(publicMessagingParticipant(shopper, 'BUYER')?.displayName).toBe('Shopper');
    expect(messageNotificationCopy(shopper, 'BUYER')).toBe('New message from @public-shopper.');
    expect(messageNotificationCopy({ ...shopper, userProfile: { showUsername: false } }, 'BUYER')).toBe('You have a new message.');
  });
});

  describe('message query projection', () => {
    it('does not leak the owner identity in quoted messages or sender fields', async () => {
      const sender = { ...privateOwner, userProfile: { ...privateOwner.userProfile, profileImage: 'private-avatar', address: 'private-address' } };
      const prisma = {
        messageThreadParticipant: { findMany: jest.fn().mockResolvedValue([]) },
        message: { findMany: jest.fn().mockResolvedValue([{
          id: 'message-1', createdAt: new Date(), visibilityState: 'VISIBLE',
          senderRole: 'BRAND_OWNER', senderUserId: sender.id, sender, deliveryReceipts: [], attachments: [],
          replyTo: { id: 'old', bodyText: 'Earlier', senderRole: 'BRAND_OWNER', senderUserId: sender.id, sender },
        }]) },
      };
      const result = await new MessagingQueryService(prisma as any).getMessages('thread');
      expect(result.items[0]).toMatchObject({
        sender: { isBrand: true, username: null, displayName: 'Public Atelier', brandLogo: 'brand-mark' },
        replyTo: { sender: { isBrand: true, username: null, displayName: 'Public Atelier' } },
        quotedMessage: { senderName: 'Public Atelier' },
      });
      const body = JSON.stringify(result);
      for (const value of ['Private', 'Owner', 'private-handle', 'private-avatar', 'private-address']) {
        expect(body).not.toContain(value);
      }
    });

    it('does not substitute personal fields for a missing brand', () => {
      expect(publicMessagingParticipant({ ...privateOwner, brand: null, userProfile: { ...privateOwner.userProfile, showUsername: true } }, 'BRAND_OWNER')).toMatchObject({
        username: null, isBrand: true, brandLogo: null, displayName: 'Brand', firstName: '', lastName: '',
      });
    });
  });
