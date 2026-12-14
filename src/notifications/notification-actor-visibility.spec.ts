import {
  isStaffActor,
  presentableNotificationActor,
  withPresentableActor,
} from './notification-actor-visibility';

describe('notification actor visibility', () => {
  it('never exposes Admin or Super Admin accounts as the actor', () => {
    expect(isStaffActor({ role: 'SuperAdmin', username: 'superadmin' })).toBe(true);
    expect(isStaffActor({ role: 'Admin', username: 'admin' })).toBe(true);
    expect(presentableNotificationActor({ role: 'Admin', username: 'admin' })).toBeNull();
    expect(
      withPresentableActor({ id: 'n1', actor: { role: 'SuperAdmin', username: 'superadmin' } }).actor,
    ).toBeNull();
  });

  it('keeps ordinary user actors', () => {
    const actor = { role: 'User', username: 'ada' };
    expect(presentableNotificationActor(actor)).toBe(actor);
    const notification = { id: 'n1', actor };
    expect(withPresentableActor(notification)).toBe(notification);
    expect(withPresentableActor({ id: 'n2', actor: null }).actor).toBeNull();
  });
});
