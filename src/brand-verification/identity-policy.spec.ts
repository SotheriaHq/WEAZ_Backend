import {identityPolicy} from './identity-policy';
describe('applicant capacity',()=>{
 it('keeps company authority and destination ownership independent of personal results',()=>{
 const p=identityPolicy({legalEntityType:'LIMITED_COMPANY',authorityType:'DIRECTOR',cacCertificateKey:'fixture'});
 expect(p.manual).toContain('authority');expect(p.payoutOwnership).toBe('UNAVAILABLE');
 expect(p.corporateOwnership).toBe('UNAVAILABLE');
 });
 it('requires mandate evidence for representatives',()=>{
 expect(identityPolicy({legalEntityType:'LIMITED_COMPANY',authorityType:'AUTHORIZED_REPRESENTATIVE',cacCertificateKey:'fixture'}).reviewEvidenceComplete).toBe(false);
 });
 it('retains document review for a sole proprietor',()=>{
 expect(identityPolicy({legalEntityType:'SOLE_PROPRIETORSHIP',authorityType:'LEGAL_OWNER'}).manual).toContain('identityDocuments');
 });
});
