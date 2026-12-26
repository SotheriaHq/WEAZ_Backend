import * as argon2 from 'argon2';
import { NotificationsService } from './notifications.service';
import { NotificationRegistry } from './notifications.registry';
import { getCriticalEmailScenarios } from './email.policy';

describe('security email preference updates', () => {
  const userId='fixture-user';
  const principal={sid:'11111111-1111-4111-8111-111111111111',authVersion:3};
  const keys=['auth.signin.new_device','auth.password.changed','auth.email.changed','auth.two_factor.disabled'];
  const setup = async () => {
    const hash=await argon2.hash('fixture-only-password');
    const record={password:hash,passwordCredentialStatus:'ENABLED',authVersion:3,status:'ACTIVE'};
    const tx:any={
      $queryRaw:jest.fn(),
      user:{findUnique:jest.fn().mockResolvedValue(record),findFirst:jest.fn().mockResolvedValue({id:userId})},
      userEmailPreference:{findUnique:jest.fn().mockResolvedValue({globalEnabled:true,securityCriticalEnabled:false}),upsert:jest.fn()},
      userEmailScenarioPreference:{findMany:jest.fn().mockResolvedValue([]),upsert:jest.fn()},
      userEmailPreferenceAudit:{createMany:jest.fn()},
    };
    tx.$transaction=jest.fn((work)=>work(tx));
    const service=Object.create(NotificationsService.prototype);
    Object.assign(service,{prisma:tx,registry:NotificationRegistry.createDefault()});
    return {service,tx,hash};
  };
  it.each(keys)('requires proof for an explicit disabling patch to %s', async key=>{
    const {service,tx}=await setup();
    expect(getCriticalEmailScenarios()).toContain(key);
    await expect(service.updateEmailSettings(userId,{scenarios:{[key]:false}},principal)).rejects.toThrow('Password and acknowledgement');
    expect(tx.userEmailScenarioPreference.upsert).not.toHaveBeenCalled();
  });
  it('does not write a stale master flag for an unrelated general email update',async()=>{
    const {service,tx}=await setup();
    await service.updateEmailSettings(userId,{globalEnabled:false},principal);
    expect(tx.userEmailPreference.upsert).toHaveBeenCalledWith(expect.objectContaining({update:{globalEnabled:false}}));
    expect(tx.userEmailPreference.upsert.mock.calls[0][0].update).not.toHaveProperty('securityCriticalEnabled');
  });
  it('requires password even for a master flag already reported as disabled',async()=>{
    const {service,tx}=await setup();
    await expect(service.updateEmailSettings(userId,{securityCriticalEnabled:false},principal)).rejects.toThrow('Password and acknowledgement');
    expect(tx.userEmailPreference.upsert).not.toHaveBeenCalled();
  });
  it('uses current session and exact password hash after acquiring the account lock',async()=>{
    const {service,tx,hash}=await setup();
    await service.updateEmailSettings(userId,{scenarios:{'auth.password.changed':false},stepUpPassword:'fixture-only-password',complianceAcknowledged:true},principal);
    expect(tx.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({password:hash,authVersion:3,refreshTokens:{some:expect.objectContaining({id:principal.sid})}})}));
    expect(tx.userEmailScenarioPreference.upsert).toHaveBeenCalled();
  });
  it('rejects proof if password or session changed before the locked write',async()=>{
    const {service,tx}=await setup();tx.user.findFirst.mockResolvedValue(null);
    await expect(service.updateEmailSettings(userId,{securityCriticalEnabled:false,stepUpPassword:'fixture-only-password',complianceAcknowledged:true},principal)).rejects.toThrow('Account changed');
    expect(tx.userEmailPreference.upsert).not.toHaveBeenCalled();
  });
});
