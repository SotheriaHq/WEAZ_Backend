type StoredLocation = {country?:string|null;state?:string|null;city?:string|null};
type InputLocation = {brandCountry?:string;brandState?:string;brandCity?:string};
const text = (value: string | null | undefined) => value?.trim() || null;
export function resolveBrandLocationPatch(previous: StoredLocation | null, input: InputLocation): StoredLocation {
  const result: StoredLocation = {};
  const country = text(input.brandCountry);
  const state = text(input.brandState);
  const countryChanged = input.brandCountry !== undefined && country !== text(previous?.country);
  const stateChanged = input.brandState !== undefined && state !== text(previous?.state);
  if(input.brandCountry !== undefined) result.country=country;
  if(input.brandState !== undefined) result.state=state;
  else if(countryChanged) result.state=null;
  if(input.brandCity !== undefined) result.city=text(input.brandCity);
  else if(countryChanged || stateChanged) result.city=null;
  return result;
}
