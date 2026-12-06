type Match = 'VERIFIED' | 'FAILED' | 'REVIEW' | 'UNAVAILABLE';
const normalize=(s:string)=>s.normalize('NFC').trim().toLowerCase().replace(/[’‘ʼ]/gu,"'").replace(/[‐‑]/gu,'-').replace(/\s+/gu,' ');
function compare(submitted:string,confirmed:string):Match {
  const a=normalize(submitted),b=normalize(confirmed);
  if(!a||!b) return 'UNAVAILABLE';
  if(!/^[\p{L}\p{M}\s'-]+$/u.test(a+b) || [a,b].some(s=>s.split(/[\s-]+/u).some(t=>t.length<2))) return 'REVIEW';
  if(a===b) return 'VERIFIED';
  const tokens=(s:string)=>s.split(/[\s'-]+/u);
  if(tokens(a).some(t=>tokens(b).includes(t)) || a.normalize('NFD').replace(/\p{M}/gu,'')===b.normalize('NFD').replace(/\p{M}/gu,'')) return 'REVIEW';
  return 'FAILED';
}
export function compareIdentityNames(input:{firstName:string;lastName:string;middleName?:string},profile:{firstName:string;lastName:string;middleName?:string}) {
  const swapped=normalize(input.firstName)!==normalize(profile.firstName) &&
    normalize(input.firstName)===normalize(profile.lastName) && normalize(input.lastName)===normalize(profile.firstName);
  const firstName=swapped?'REVIEW':compare(input.firstName,profile.firstName);
  const lastName=swapped?'REVIEW':compare(input.lastName,profile.lastName);
  let middleName=compare(input.middleName??'',profile.middleName??'');
  if(middleName==='FAILED') middleName='REVIEW';
  const state=firstName==='FAILED'||lastName==='FAILED'?'FAILED':
    firstName==='VERIFIED' && lastName==='VERIFIED' && middleName!=='REVIEW'?'VERIFIED':'REVIEW';
  return {firstName,lastName,middleName,state} as const;
}
