import { lstatSync, realpathSync } from 'node:fs';
import { verifySelectedSitSeedCredential } from './selected-sit-seed-credential.private';

jest.mock('node:fs',()=>({lstatSync:jest.fn(),realpathSync:jest.fn()}));
const lstat=lstatSync as jest.Mock;
const realpath=realpathSync as unknown as jest.Mock;
const dir='/run/credentials/aru-sit-seed-broker@fixture.service';
const file=dir+'/db-url';
const uid=994;
const d={dev:11n,ino:12n,uid:0n,gid:0n,mode:0o40550n,size:0n,isDirectory:()=>true,isFile:()=>false};
const f={dev:11n,ino:13n,uid:0n,gid:0n,mode:0o100440n,size:160n,isDirectory:()=>false,isFile:()=>true};
const proof=(a=d,b=f,path=dir)=>JSON.stringify([path,a.dev,a.ino,a.uid,a.gid,a.mode&0o7777n,
  b.dev,b.ino,b.uid,b.gid,b.mode&0o7777n,b.size].map(String));
function install(a=d,b=f){
  lstat.mockImplementation((path:string,options:{bigint:boolean})=>{
    expect(options).toEqual({bigint:true});
    if(path===dir)return a;if(path===file)return b;throw Error('unexpected path');
  });
  realpath.mockImplementation((path:string)=>path);
}
describe('private fixed systemd credential guard',()=>{
  beforeEach(()=>{jest.resetAllMocks();install();});
  it('allows exact root-owned ACL-only mode with immutable launcher proof',()=>{
    expect(verifySelectedSitSeedCredential(dir,uid,proof())).toBe(file);
  });
  it.each([0o100400n,0o100600n])('preserves owner-only private mode without ACL proof',mode=>{
    install({...d,uid:994n,mode:0o40700n},{...f,uid:994n,mode});
    expect(verifySelectedSitSeedCredential(dir,uid,undefined)).toBe(file);
    expect(()=>verifySelectedSitSeedCredential(dir,uid,proof())).toThrow('denied');
  });
  it.each([undefined,'','[]',' {}',proof().replace('"13"','"14"'),proof()+' '])(
    'denies absent, malformed, mismatched or noncanonical proof',bad=>{
      expect(()=>verifySelectedSitSeedCredential(dir,uid,bad)).toThrow('denied');
    });
  it.each([0o100444n,0o100460n,0o100640n,0o100044n,0o100000n])(
    'denies broader or unreadable file mode even with matching token',mode=>{
      const b={...f,mode};install(d,b);
      expect(()=>verifySelectedSitSeedCredential(dir,uid,proof(d,b))).toThrow('denied');
    });
  it.each([{uid:1n},{gid:1n},{dev:99n},{size:0n},{size:16385n},{isFile:()=>false}])(
    'denies wrong file metadata/symlink even with matching token',patch=>{
      const b={...f,...patch};install(d,b);
      expect(()=>verifySelectedSitSeedCredential(dir,uid,proof(d,b))).toThrow('denied');
    });
  it.each([{uid:1n},{gid:1n},{mode:0o40555n},{mode:0o40750n},{isDirectory:()=>false}])(
    'denies wrong directory metadata/symlink even with matching token',patch=>{
      const a={...d,...patch};install(a,f);
      expect(()=>verifySelectedSitSeedCredential(dir,uid,proof(a,f))).toThrow('denied');
    });
  it('denies detached proof after file/dir inode or size changes',()=>{
    install({...d,ino:40n},f);
    expect(()=>verifySelectedSitSeedCredential(dir,uid,proof())).toThrow('denied');
    install(d,{...f,ino:40n});
    expect(()=>verifySelectedSitSeedCredential(dir,uid,proof())).toThrow('denied');
    install(d,{...f,size:159n});
    expect(()=>verifySelectedSitSeedCredential(dir,uid,proof())).toThrow('denied');
  });
  it('denies altered canonical filesystem path',()=>{
    realpath.mockImplementation((path:string)=>path===file?'/tmp/other':path);
    expect(()=>verifySelectedSitSeedCredential(dir,uid,proof())).toThrow('denied');
  });
  it.each([undefined,'/run/credentials/other@fixture.service',dir+'/other',dir.replace('.service','.socket')])(
    'denies wrong service credential directory',path=>{
      expect(()=>verifySelectedSitSeedCredential(path,uid,proof())).toThrow('denied');
    });
  it('denies invalid runtime uid, alternate arbitrary prefix and unsafe owner-only directory',()=>{
    expect(()=>verifySelectedSitSeedCredential(dir,0,proof())).toThrow('denied');
    expect(()=>verifySelectedSitSeedCredential(dir,uid,proof(),'/tmp/')).toThrow('denied');
    install({...d,mode:0o40777n},{...f,mode:0o100400n});
    expect(()=>verifySelectedSitSeedCredential(dir,uid,undefined)).toThrow('denied');
  });
});
