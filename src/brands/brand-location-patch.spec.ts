import { resolveBrandLocationPatch } from './brand-location-patch';
const old = {country:'Nigeria',state:'Lagos State',city:'Eti-Osa'};
describe('brand dependent location patch',()=>{
  it('clears omitted state and city after country change',()=>expect(resolveBrandLocationPatch(old,{brandCountry:'American Samoa'})).toEqual({country:'American Samoa',state:null,city:null}));
  it('clears omitted city after state change',()=>expect(resolveBrandLocationPatch(old,{brandState:'Ogun State'})).toEqual({state:'Ogun State',city:null}));
  it('preserves same location and unrelated profile saves',()=>{expect(resolveBrandLocationPatch(old,{})).toEqual({});expect(resolveBrandLocationPatch(old,{brandCountry:'Nigeria'})).toEqual({country:'Nigeria'});});
  it('accepts explicitly supplied new dependent selections',()=>expect(resolveBrandLocationPatch(old,{brandCountry:'Ghana',brandState:'Greater Accra',brandCity:'Accra'})).toEqual({country:'Ghana',state:'Greater Accra',city:'Accra'}));
});
