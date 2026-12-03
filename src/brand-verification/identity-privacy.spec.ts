import { identityDigest, parseIdentityRequest, projectDraft } from './identity-privacy';
describe('identity privacy',()=>{
  it('only keeps allowed scalar draft values and address fields',()=>{
    expect(projectDraft({bvn:'SECRET',ownerLegalFirstName:{bvn:'SECRET'},ownerNin:'fixture',
      businessAddress:{city:'Lagos',accountNumber:'SECRET'}})).toEqual({ownerNin:'fixture',businessAddress:{city:'Lagos'}});
  });
  it('returns generic validation failures',()=>{
    expect(()=>parseIdentityRequest({bvn:'PRIVATE_FIXTURE'})).toThrow('Invalid identity request');
  });
  it('rotates keys without changing fingerprints generated with the previous key',()=>{
    const saved=process.env;
    try {
      process.env={...saved,KYC_ACTIVE_KEY_ID:'new',KYC_HMAC_KEY_new:'5'.repeat(64),KYC_HMAC_KEY_old:'6'.repeat(64)};
      const old=identityDigest('input',['fixture'],'old');
      expect(old).not.toEqual(identityDigest('input',['fixture']));
      expect(identityDigest('input',['fixture'],old.split('.')[0])).toBe(old);
      expect(identityDigest('inbox',['fixture'],'old')).not.toBe(old);
    } finally {process.env=saved;}
  });
});
