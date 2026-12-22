import { PaymentService } from './payment.service';

describe('Verified checkout card memory requires explicit consent', () => {
  const makeService = () => {
    const service = Object.create(PaymentService.prototype) as PaymentService;
    const tx = {};
    const prisma = {$transaction: jest.fn().mockImplementation((callback) => callback(tx))};
    const upsert = jest.fn().mockResolvedValue({id:'saved-card'});
    Object.assign(service,{prisma,upsertVerifiedPaystackCard:upsert});
    return {service,prisma,upsert};
  };
  const attempt = {id:'checkout-1',buyerId:'buyer-1',provider:'PAYSTACK',channel:'CARD',paystackMerchantId:'merchant-1',paystackEnvironment:'test'};
  const authorization = {channel:'CARD',reusable:true,authorizationCode:'synthetic'} as never;
  it.each([{}, {saveNewCard:false}, {saveNewCard:true}, {saveNewCard:true,saveNewCardConsent:false}, {saveNewCard:true,saveNewCardConsent:true,useSavedCard:true}])('never saves without explicit new-card agreement %#', async (requestSnapshot) => {
    const {service,prisma,upsert}=makeService();
    expect(await service.rememberVerifiedCheckoutCard({...attempt,requestSnapshot},authorization)).toBeNull();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });
  it('remembers only a verified explicitly opted-in new card', async () => {
    const {service,prisma,upsert}=makeService();
    expect(await service.rememberVerifiedCheckoutCard({...attempt,requestSnapshot:{saveNewCard:true,saveNewCardConsent:true,email:'buyer@example.com'}},authorization)).toEqual({id:'saved-card'});
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledTimes(1);
  });
});
