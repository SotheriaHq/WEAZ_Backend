import { identityControls, PaystackIdentityProvider } from './paystack-identity';
describe('restricted identity transport', () => {
  const saved = process.env;
  const original = global.fetch;
  const provider = new PaystackIdentityProvider();
  const scope = {merchant:'sandbox', environment:'test' as const};
  const input = {firstName:'Fixture',lastName:'Person',bvn:'fixture',bankCode:'fixture',accountNumber:'fixture'};
  beforeEach(() => {
    process.env = {PAYSTACK_DEPLOYMENT:'test',PAYSTACK_MERCHANT_ID:'sandbox',PAYSTACK_SECRET_KEY:'sk_test_'+'a'.repeat(40),
      KYC_POLICY_VERSION:'v1',KYC_CONSENT_VERSION:'v1',KYC_PROCESSING_APPROVAL:'fixture',KYC_PROVIDER_ENABLED:'true'};
    global.fetch = jest.fn();
  });
  afterEach(() => {process.env=saved;global.fetch=original;});
  it('defaults to closed and rejects malformed flags', () => {
    expect(identityControls({}).execution).toBe(false);
    expect(identityControls({...process.env,KYC_COLLECTION_ENABLED:'yes'}).execution).toBe(false);
  });
  it('refuses wrong scope before network', async () => {
    await expect(provider.create({...scope,merchant:'other'},'test@example.invalid')).rejects.toThrow('DISABLED');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('maps admitted identification to pending only', async () => {
    (fetch as jest.Mock).mockResolvedValue({status:202,json:async()=>({status:true})});
    await expect(provider.identify(scope,'CUS_fixture',input)).resolves.toBe('PENDING');
  });
  it('never retries an uncertain write or exposes request values', async () => {
    (fetch as jest.Mock).mockRejectedValue(Error(input.accountNumber));
    await expect(provider.identify(scope,'CUS_fixture',input)).rejects.toThrow('UNKNOWN');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('returns the rate limit without an immediate second call', async () => {
    (fetch as jest.Mock).mockResolvedValue({status:429,headers:new Headers({'x-ratelimit-reset':'45'})});
    await expect(provider.profile(scope,'CUS_fixture')).rejects.toMatchObject({reason:'RATE_LIMITED',retryAfterSeconds:45});
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
