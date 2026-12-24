import { parseBusinessContactPhone, presentBusinessContactPhone, readOwnerBusinessContactPhone } from './business-contact-phone.policy';
const phone = '+2348031234567';
describe('independent business contact phone',()=>{
  it('requires explicit boolean and canonical international phone, and never reads account identity',()=>{
    expect(parseBusinessContactPhone({businessContactPhone:phone,businessContactPhonePublic:false})).toEqual({businessContactPhone:phone,businessContactPhonePublic:false});
    for(const bad of [{businessContactPhone:phone},{businessContactPhone:'08031234567',businessContactPhonePublic:true},{businessContactPhone:'bad',businessContactPhonePublic:false},{businessContactPhone:phone,businessContactPhonePublic:'true'},{businessContactPhone:phone,businessContactPhonePublic:true,phoneNumber:phone}])expect(()=>parseBusinessContactPhone(bad)).toThrow();
  });
  it('clears both number and opt-in and fails closed for malformed stored data',()=>{
    expect(parseBusinessContactPhone({businessContactPhone:null,businessContactPhonePublic:true})).toEqual({businessContactPhone:null,businessContactPhonePublic:false});
    expect(presentBusinessContactPhone({businessContactPhone:'bad',businessContactPhonePublic:true},false)).toEqual({phone:null,businessPhone:null,businessPhonePublic:null});
  });
  it('keeps private contact owner-only and discloses only explicit opted in public contact',()=>{
    const hidden={businessContactPhone:phone,businessContactPhonePublic:false};
    expect(presentBusinessContactPhone(hidden,false)).toEqual({phone:null,businessPhone:null,businessPhonePublic:null});
    expect(readOwnerBusinessContactPhone(hidden)).toEqual(hidden);
    expect(presentBusinessContactPhone(hidden,true)).toEqual({phone:null,businessPhone:null,businessPhonePublic:false});
    expect(presentBusinessContactPhone({...hidden,businessContactPhonePublic:true},false)).toEqual({phone,businessPhone:null,businessPhonePublic:null});
  });
});
