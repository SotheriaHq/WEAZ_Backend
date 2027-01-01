import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const deny=():never=>{throw Error('denied');};
const DEFAULT_PREFIX='/run/credentials/aru-sit-seed-broker@';

/** Only called after fixed immutable Python launcher has independently verified
 * exact systemd ACL + readonly mount; no caller-supplied capability. A fixture
 * may use another statically selected systemd unit prefix, never request data.
 * Returns a fixed credential filename after exact metadata and proof checks.
 */
export function verifySelectedSitSeedCredential(
  credentialDir:string|undefined, brokerUid:number, aclProof:string|undefined,
  expectedPrefix=DEFAULT_PREFIX,
):string {
  if(!Number.isSafeInteger(brokerUid)||brokerUid<=0||
    !/^\/run\/credentials\/[a-z0-9][a-z0-9-]*@$/.test(expectedPrefix)||
    typeof credentialDir!=='string'||!credentialDir.startsWith(expectedPrefix)||
    !/^[^/\x00-\x1f\x7f]+\.service$/.test(credentialDir.slice(expectedPrefix.length)))return deny();
  const credential=join(credentialDir,'db-url');
  const dir=lstatSync(credentialDir,{bigint:true}),file=lstatSync(credential,{bigint:true});
  if(!dir.isDirectory()||!file.isFile()||realpathSync(credentialDir)!==credentialDir||
    realpathSync(credential)!==credential||file.size<=0n||file.size>16384n)return deny();
  const uid=BigInt(brokerUid),dirMode=dir.mode&0o7777n,fileMode=file.mode&0o7777n;
  // Original owner-only mode. Preserve root or broker ownership, and refuse
  // any unexpected proof/mutable directory, even if the file itself is private.
  if(fileMode===0o400n||fileMode===0o600n){
    if(aclProof!==undefined||![0n,uid].includes(file.uid)||![0n,uid].includes(dir.uid)||
      dirMode&0o022n)return deny();
    return credential;
  }
  // systemd255 can represent a single named-user ACL as 0440/0550 mode.
  // The group bits are ACL masks, NOT permission for the owning group. Accept
  // only the exact immutable root:root pair whose POSIX ACL and read-only mount
  // were verified by our fixed launcher before exec. Never accept broad group
  // access or a detached proof, and bind full metadata including dev+inode.
  if(fileMode!==0o440n||dirMode!==0o550n||file.uid!==0n||file.gid!==0n||
    dir.uid!==0n||dir.gid!==0n||dir.dev!==file.dev||typeof aclProof!=='string')return deny();
  const expected=JSON.stringify([credentialDir,dir.dev,dir.ino,dir.uid,dir.gid,dirMode,
    file.dev,file.ino,file.uid,file.gid,fileMode,file.size].map(String));
  if(aclProof!==expected)return deny();
  return credential;
}
