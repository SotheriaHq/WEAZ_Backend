type Application={legalEntityType:string|null;authorityType:string|null;authorityProofKey?:string|null;cacCertificateKey?:string|null};

export function identityPolicy(app:Application) {
  const personal=app.legalEntityType==='SOLE_PROPRIETORSHIP' && app.authorityType==='LEGAL_OWNER';
  const known=['SOLE_PROPRIETORSHIP','BUSINESS_NAME','LIMITED_COMPANY','PARTNERSHIP','OTHER'].includes(app.legalEntityType??'') &&
    ['LEGAL_OWNER','DIRECTOR','AUTHORIZED_REPRESENTATIVE'].includes(app.authorityType??'');
  return {
    track:personal?'INDIVIDUAL':'BUSINESS',
    mandatory:['personalBank','firstName','lastName'] as const,
    manual:personal?['identityDocuments','registration','visit']:['identityDocuments','companyRegistration','authority','visit'],
    reviewEvidenceComplete:known && Boolean(app.cacCertificateKey) &&
      (app.authorityType!=='AUTHORIZED_REPRESENTATIVE' || Boolean(app.authorityProofKey)),
    corporateOwnership:'UNAVAILABLE', payoutOwnership:'UNAVAILABLE',
  };
}
