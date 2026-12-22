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
      displayName: 'Public Atelier', profileImage: 'brand-mark',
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
