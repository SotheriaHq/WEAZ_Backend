/** Pure route-family recognition shared by pre-parser ingress and telemetry.
 * Decode at most four levels; normalize slash and dot segments only for denial,
 * never for authorization or forwarding. */
export function selectedSetupPathFamily(rawPath:string,base:'selected-sit-setup'|'selected-sit-setup-screen'='selected-sit-setup'):boolean {
  let path=rawPath;
  const family=new RegExp('^/auth/'+base+'(?:/|$)','i');
  for(let depth=0;depth<=4;depth++){
    const normalized=path.replace(/\\/g,'/').replace(/\/{2,}/g,'/');
    const parts:string[]=[];
    for(const segment of normalized.split('/')){
      if(!segment||segment==='.')continue;
      if(segment==='..'){parts.pop();continue;}
      parts.push(segment);
    }
    if(family.test(normalized)||family.test('/'+parts.join('/')))return true;
    const decoded=path.replace(/%([0-9a-f]{2})/gi,(_,hex:string)=>String.fromCharCode(parseInt(hex,16)));
    if(decoded===path)break;
    path=decoded;
  }
  return false;
}
export function selectedSetupTelemetryRoute(value:unknown):boolean {
  if(typeof value!=='string')return false;
  let decoded=value;
  for(let depth=0;depth<=4;depth++){
    const candidates=decoded.replace(/\\/g,'/').match(/(?:https?:\/\/[^\s/]+)?\/[^\s"'<>]*/gi)??[];
    for(let candidate of candidates){
      if(/^https?:\/\//i.test(candidate)){try{candidate=new URL(candidate).pathname;}catch{continue;}}
      const path=candidate.split(/[?#]/)[0];
      if(selectedSetupPathFamily(path)||selectedSetupPathFamily(path,'selected-sit-setup-screen'))return true;
    }
    const next=decoded.replace(/%([0-9a-f]{2})/gi,(_,hex:string)=>String.fromCharCode(parseInt(hex,16)));
    if(next===decoded)break;
    decoded=next;
  }
  return false;
}
