import { lookupIsolatedCommerceRoute, proposedIsolatedCommerceAdmission, type Pilot, type PilotActor, type PilotAuthority } from './isolated-checkout-permit-policy';

const now = 1000;
const actorAuthority = (id: string,role: PilotAuthority['role']): PilotAuthority => ({
  id,role,authVersion:2,current:true,verifiedMailbox:true,verifiedFactor:role !== 'User',
});
const buyer = actorAuthority('buyer','User');
const sellerOwner = actorAuthority('seller','User');
const claimant = actorAuthority('claimant','Admin');
const approver = actorAuthority('approver','SuperAdmin');
const actor = (p: PilotAuthority): PilotActor => ({
  id:p.id,role:p.role,authVersion:p.authVersion,sessionId:'session-'+p.id,
  currentSession:true,permissionCodes:['disputes.claim','disputes.resolve','disputes.refund'],
});
const pilot = (p: Partial<Pilot> = {}): Pilot => ({
  environment:'sit',merchantMode:'test',merchantId:'test-separate-merchant',
  expiresAt:2000,revoked:false,stage:'QUOTED',buyer,claimant,approver,sellerOwner,extensionTarget:'PRODUCTION',extensionDays:2,extensionRequestId:null,
  configurationId:'config',intentId:'intent',orderId:null,
  customCheckoutSessionId:'custom-session', unifiedCheckoutSessionId:null,
  quoteDigest:'quote',idempotencyKey:'one-init',reference:null,disputeId:null,permitId:null,
  netMinor:100000n,grossMinor:null,feeMinor:null,
  approvedCheckoutCallback:'https://isolated.invalid/return',approvedIssueType:'UNREASONABLE_DELAY',...p,
});
type Request = Parameters<typeof proposedIsolatedCommerceAdmission>[1];
const checkoutResources = {
  configurationId:'config',intentId:'intent',customCheckoutSessionId:'custom-session',
  checkoutBuyerId:'buyer',quoteDigest:'quote',idempotencyKey:'one-init',oneCustomBagLine:true,noOtherCapture:true,
};
const initBody = {
  paymentMethod:'PAYSTACK',channel:'CARD',rawCardOrSavedMethod:false,paymentConsent:true,
  acceptedLegalDocuments:true,acceptProviderFee:true,expectedCurrency:'NGN',expectedTotalMinor:100000n,
  callbackUrl:'https://isolated.invalid/return',promoOrStandardDelivery:false,
};
const checkoutApproval = {
  approverId:approver.id,approverAuthVersion:approver.authVersion,quoteDigest:'quote',
  idempotencyKey:'one-init',netMinor:100000n,expectedCurrency:'NGN',
  callbackUrl:'https://isolated.invalid/return',expiresAt:1500,consumedInThisTransaction:true,
};
const init = (r: Partial<Request> = {}): Request => ({
  method:'POST',route:'/payment/initialize-unified', actor:actor(buyer), requestId:'request',
  operationDigest:'digest',resources:checkoutResources,body:initBody,checkoutApproval,...r,
});
const captured = (p: Partial<Pilot> = {}): Pilot => pilot({
  stage:'CAPTURED',unifiedCheckoutSessionId:'unified-session',reference:'ref',orderId:'order',
  grossMinor:101600n,feeMinor:1600n,...p,
});
const capturedResources = {
  intentId:'intent',unifiedCheckoutSessionId:'unified-session',checkoutBuyerId:'buyer',
  orderId:'order',orderBuyerId:'buyer',reference:'ref',merchantId:'test-separate-merchant',captureMode:'test',
  oneCustomBagLine:true,singleAppliedCapture:true,buyerFeeAcceptance:true,noOpenProposalOrHistory:true,
  activeOrder:true,disputeId:'dispute',activeDisputeClaimantId:'claimant',
};
const claimed = (p: Partial<Pilot> = {}): Pilot => captured({stage:'CLAIMED',disputeId:'dispute',...p});
const proof = (a: PilotAuthority) => ({
  actorId:a.id,sessionId:'session-'+a.id,authVersion:a.authVersion,digest:'digest',requestId:'request',
  consumedInThisTransaction:true,
});
const issue = (r: Partial<Request> = {}): Request => ({
  method:'POST',route:'/admin/custom-order-queue/orders/:id/test-fee-refund-permit',
  actor:actor(approver),requestId:'request',operationDigest:'digest',proof:proof(approver),
  resources:capturedResources, body:{explicitPermitApproval:true,netMinor:100000n,grossMinor:101600n},...r,
});
const resolve = (r: Partial<Request> = {}): Request => ({
  method:'POST',route:'/admin/dispute-queue/:id/test-fee-refund-resolution',actor:actor(claimant),
  requestId:'request',operationDigest:'digest',proof:proof(claimant),
  resources:{...capturedResources,permitId:'permit',exactPermitUnconsumed:true},
  body:{resolution:'CANCEL_AND_REFUND',partialAmountOrExtension:false},...r,
});
describe('proposal-only exact isolated ingress contract (no runtime wiring)', () => {
  it('lists exact canonical routes only, no arbitrary admin, mock, transfer or recovery access', () => {
    expect(lookupIsolatedCommerceRoute('POST','/payment/initialize-unified')).toBe('INITIALIZE');
    expect(lookupIsolatedCommerceRoute('POST','/admin/custom-order-queue/orders/:id/test-fee-refund-permit')).toBe('ISSUE_PERMIT');
    for (const route of [
      '/payment/mock/:reference/simulate','/payment/saved-cards','/payment/cards/validate',
      '/payment/webhook/paystack','/payment/reconcile/stale','/custom-orders/:id/checkout/prepare',
      '/admin/users','/admin/finance/standard-delivery-pilot','/admin/dispute-queue/:id/handover',
      '/admin/custom-order-queue/refunds/:id/reconcile','/auth/security/mfa/recovery-codes/regenerate',
      '/payment/initialize-unified/','/payment/%69nitialize-unified','/payment//initialize-unified',
      '/payment/initialize-unified?other=true','/payment/../payment/initialize-unified',
    ]) expect(lookupIsolatedCommerceRoute('POST',route)).toBeNull();
    expect(lookupIsolatedCommerceRoute('GET','/payment/initialize-unified')).toBeNull();
  });
  it('fresh buyer price-preview creates an intent, create submits a bag session (not paid order), then quote', () => {
    expect(proposedIsolatedCommerceAdmission(pilot({stage:'EMPTY',intentId:null,customCheckoutSessionId:null}),
      init({route:'/custom-orders/price-preview',resources:{configurationId:'config',noOtherCapture:true}}),now)).toBe(true);
    expect(proposedIsolatedCommerceAdmission(pilot({stage:'PREVIEWED',customCheckoutSessionId:null}),
      init({route:'/custom-orders',resources:{configurationId:'config',intentId:'intent',noOtherCapture:true}}),now)).toBe(true);
    expect(proposedIsolatedCommerceAdmission(pilot({stage:'BAGGED'}),
      init({route:'/payment/quote-isolated-unified'}),now)).toBe(true);
    expect(proposedIsolatedCommerceAdmission(pilot({stage:'BAGGED',orderId:'pre-existing'}),
      init({route:'/payment/quote-isolated-unified'}),now)).toBe(false);
  });
  it('binds fee-aware hosted checkout to exact one-time owner-approved quote and authority', () => {
    expect(proposedIsolatedCommerceAdmission(pilot(),init(),now)).toBe(true);
    for (const patch of [
      {expectedTotalMinor:101600n},{expectedCurrency:'USD'},{paymentConsent:false},
      {acceptProviderFee:false},{acceptedLegalDocuments:false},{rawCardOrSavedMethod:true},
      {promoOrStandardDelivery:true},{channel:'BANK_TRANSFER'},{callbackUrl:'https://other.invalid'},
    ]) expect(proposedIsolatedCommerceAdmission(pilot(),init({body:{...initBody,...patch}}),now)).toBe(false);
    for (const patch of [
      {checkoutApproval:undefined},{checkoutApproval:{...checkoutApproval,consumedInThisTransaction:false}},
      {checkoutApproval:{...checkoutApproval,expiresAt:now}},
      {checkoutApproval:{...checkoutApproval,approverAuthVersion:1}},
      {checkoutApproval:{...checkoutApproval,quoteDigest:'other'}},
      {resources:{...checkoutResources,oneCustomBagLine:false}},
      {resources:{...checkoutResources,noOtherCapture:false}},
      {resources:{...checkoutResources,intentId:'foreign'}},
      {resources:{...checkoutResources,idempotencyKey:'new-attempt'}},
      {actor:actor(claimant)},
    ]) expect(proposedIsolatedCommerceAdmission(pilot(),init(patch),now)).toBe(false);
  });
  it('never uses pre-existing order/reference or production, expired, same-person or revoked scope', () => {
    for (const patch of [
      {environment:'production' as const},{merchantMode:'live' as const},{expiresAt:now},
      {expiresAt:Number.NaN},{revoked:true},{reference:'old-ref'},
      {unifiedCheckoutSessionId:'existing'},{stage:'INITIALIZED' as const},
      {claimant:approver},{sellerOwner:buyer},{approver:{...approver,verifiedFactor:false}},
      {approver:{...approver,verifiedMailbox:false}},{claimant:{...claimant,current:false}},
    ]) expect(proposedIsolatedCommerceAdmission(pilot(patch),init(),now)).toBe(false);
  });
  it('verify only uses minted provider reference/session and never accepts a preexisting order', () => {
    const p = pilot({stage:'INITIALIZED',unifiedCheckoutSessionId:'unified-session',reference:'ref'});
    const r = init({route:'/payment/verify',resources:capturedResources,body:{gateway:'PAYSTACK'}});
    expect(proposedIsolatedCommerceAdmission(p,r,now)).toBe(true);
    for (const patch of [{reference:'old-ref'},{unifiedCheckoutSessionId:'foreign'},{captureMode:'live'},
      {merchantId:'foreign'},{checkoutBuyerId:'foreign'}])
      expect(proposedIsolatedCommerceAdmission(p,{...r,resources:{...capturedResources,...patch}},now)).toBe(false);
    expect(proposedIsolatedCommerceAdmission({...p,orderId:'old-order'},r,now)).toBe(false);
  });
  it('only actual seller acceptance, exact extension and buyer rejection can open the required dispute',()=>{
    const sellerResources={...capturedResources,sellerOwnerId:sellerOwner.id,acceptedOrder:true};
    const accept=init({route:'/brands/:brandId/custom-orders/:id/accept',actor:actor(sellerOwner),resources:sellerResources});
    expect(proposedIsolatedCommerceAdmission(captured(),accept,now)).toBe(true);
    expect(proposedIsolatedCommerceAdmission(captured(),{...accept,actor:actor(buyer)},now)).toBe(false);
    const extension=init({route:'/brands/:brandId/custom-orders/:id/extension-requests',actor:actor(sellerOwner),
      resources:sellerResources,body:{extensionTarget:'PRODUCTION',extensionDays:2}});
    expect(proposedIsolatedCommerceAdmission(captured({stage:'BRAND_ACCEPTED'}),extension,now)).toBe(true);
    expect(proposedIsolatedCommerceAdmission(captured({stage:'BRAND_ACCEPTED'}),{...extension,body:{extensionTarget:'PRODUCTION',extensionDays:3}},now)).toBe(false);
    const p=captured({stage:'EXTENSION_REQUESTED',extensionRequestId:'extension'});
    const r=init({route:'/custom-orders/:id/extension-requests/:requestId/respond',
      resources:{...capturedResources,extensionRequestId:'extension',extensionOpen:true},body:{extensionResponse:'REJECTED'}});
    expect(proposedIsolatedCommerceAdmission(p,r,now)).toBe(true);
    expect(proposedIsolatedCommerceAdmission(p,{...r,body:{extensionResponse:'ACCEPTED'}},now)).toBe(false);
    expect(proposedIsolatedCommerceAdmission(p,{...r,resources:{...r.resources,extensionRequestId:'other'}},now)).toBe(false);
    expect(proposedIsolatedCommerceAdmission(captured(),r,now)).toBe(false);
    expect(lookupIsolatedCommerceRoute('POST','/custom-orders/:id/report-issue')).toBeNull();
  });
  it('claim and permit preview only work under exact distinct current actors and permissions', () => {
    const c = init({route:'/admin/dispute-queue/:id/claim',actor:actor(claimant),
      resources:{...capturedResources,activeDisputeClaimantId:null}});
    expect(proposedIsolatedCommerceAdmission(claimed({stage:'DISPUTE_OPEN'}),c,now)).toBe(true);
    expect(proposedIsolatedCommerceAdmission(claimed({stage:'DISPUTE_OPEN'}),
      {...c,resources:capturedResources},now)).toBe(false);
    expect(proposedIsolatedCommerceAdmission(claimed(),issue({method:'GET',proof:undefined}),now)).toBe(true);
    expect(proposedIsolatedCommerceAdmission(claimed(),issue({method:'GET',actor:actor(claimant)}),now)).toBe(false);
  });
  it('permit issue requires exact verified and consumed action-bound proof, net/gross, claim and no history', () => {
    expect(proposedIsolatedCommerceAdmission(claimed(),issue(),now)).toBe(true);
    for (const patch of [
      {proof:undefined},{proof:{...proof(approver),consumedInThisTransaction:false}},
      {proof:{...proof(approver),requestId:'other'}},{proof:{...proof(approver),digest:'other'}},
      {proof:{...proof(approver),sessionId:'other'}},{proof:{...proof(approver),authVersion:1}},
      {actor:actor(claimant)},{actor:{...actor(approver),permissionCodes:[]}},
      {body:{explicitPermitApproval:true,netMinor:100001n,grossMinor:101600n}},
      {resources:{...capturedResources,activeDisputeClaimantId:'other'}},
      {resources:{...capturedResources,noOpenProposalOrHistory:false}},
    ]) expect(proposedIsolatedCommerceAdmission(claimed(),issue(patch),now)).toBe(false);
    expect(proposedIsolatedCommerceAdmission(claimed({permitId:'already-issued'}),issue(),now)).toBe(false);
  });
  it('resolution requires the current independent claimant, exact permit, full net refund and strict proof', () => {
    const p = claimed({stage:'PERMIT_ISSUED',permitId:'permit'});
    expect(proposedIsolatedCommerceAdmission(p,resolve(),now)).toBe(true);
    for (const patch of [
      {actor:actor(approver)},{proof:undefined},{proof:{...proof(claimant),consumedInThisTransaction:false}},
      {resources:{...capturedResources,permitId:'other',exactPermitUnconsumed:true}},
      {resources:{...capturedResources,permitId:'permit',exactPermitUnconsumed:false}},
      {body:{resolution:'PARTIAL_REFUND',partialAmountOrExtension:true}},
      {actor:{...actor(claimant),permissionCodes:['disputes.resolve']}},
    ]) expect(proposedIsolatedCommerceAdmission(p,resolve(patch),now)).toBe(false);
    expect(proposedIsolatedCommerceAdmission({...p,stage:'HANDOFF'},resolve(),now)).toBe(false);
  });
});
