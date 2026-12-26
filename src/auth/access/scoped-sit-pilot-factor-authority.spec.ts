import { scopedFactorAuthorityDigest } from './scoped-sit-pilot-factor-authority';

describe('scoped pilot factor authority identity', () => {
  const at = new Date('2026-12-25T10:00:00Z');
  const a = { id: 'factor-a', kind: 'TOTP', verifiedAt: at };
  const b = { id: 'factor-b', kind: 'PASSKEY', verifiedAt: at };
  it('binds the complete verified identity set without factor secrets', () => {
    const original = scopedFactorAuthorityDigest([a,b]);
    expect(original).toMatch(/^[0-9a-f]{64}$/);
    expect(scopedFactorAuthorityDigest([b,a])).toBe(original);
    expect(scopedFactorAuthorityDigest([a])).not.toBe(original);
    expect(scopedFactorAuthorityDigest([a,{...b,id:'replacement'}])).not.toBe(original);
    expect(scopedFactorAuthorityDigest([a,{...b,verifiedAt:new Date(at.getTime()+1)}])).not.toBe(original);
    expect(scopedFactorAuthorityDigest([a,a])).toBeNull();
    expect(scopedFactorAuthorityDigest([{...a,verifiedAt:null}])).toBeNull();
    expect(scopedFactorAuthorityDigest([])).toBeNull();
  });
});
