import { randomUUID } from 'node:crypto';
import { ContentMediaViewSlot } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { validateDesignManifestShape } from './design-media-manifest';
import { FinalizeDesignUploadDto } from '../designs/dto/finalize-design-upload.dto';
import { InitializeDesignMediaUploadDto } from '../designs/dto/initialize-design-upload.dto';

describe('explicit atomic design media edit contract',()=>{
  const old=[randomUUID(),randomUUID()],upload=randomUUID();
  const items=[{uploadId:upload,viewSlot:ContentMediaViewSlot.FRONT},{mediaId:old[1],viewSlot:ContentMediaViewSlot.BACK}];
  const manifest={baseMediaIds:old,items};
  it('requires exact retained/upload references, final unique slots and one cover',()=>{
    expect(validateDesignManifestShape(manifest,[upload],0)).toEqual({retained:[old[1]],uploads:[upload]});
    for(const cover of [undefined,-1,2,0.5])expect(()=>validateDesignManifestShape(manifest,[upload],cover)).toThrow();
    expect(()=>validateDesignManifestShape(manifest,[],0)).toThrow();
    expect(()=>validateDesignManifestShape(manifest,[upload,randomUUID()],0)).toThrow();
    expect(()=>validateDesignManifestShape({...manifest,baseMediaIds:[old[0],old[0]]},[upload],0)).toThrow();
    expect(()=>validateDesignManifestShape({...manifest,items:[items[0],{...items[1],viewSlot:ContentMediaViewSlot.FRONT}]},[upload],0)).toThrow();
    expect(()=>validateDesignManifestShape({...manifest,items:[{...items[0],mediaId:old[0]},items[1]]},[upload],0)).toThrow();
    expect(()=>validateDesignManifestShape({...manifest,items:[items[0],{mediaId:randomUUID(),viewSlot:ContentMediaViewSlot.BACK}]},[upload],0)).toThrow();
  });
  it('admits only the explicit zero-row metadata shape, never an empty ordinary replacement',()=>{
    const empty={mode:'EMPTY_DRAFT_METADATA_ONLY' as const,baseMediaIds:[],items:[]};
    expect(validateDesignManifestShape(empty,[],undefined)).toEqual({retained:[],uploads:[]});
    expect(()=>validateDesignManifestShape({baseMediaIds:[],items:[]},[],undefined)).toThrow();
    expect(()=>validateDesignManifestShape({...empty,baseMediaIds:old},[],undefined)).toThrow();
    expect(()=>validateDesignManifestShape({...empty,items},[upload],0)).toThrow();
    expect(()=>validateDesignManifestShape(empty,[upload],undefined)).toThrow();
    expect(()=>validateDesignManifestShape(empty,[],0)).toThrow();
    expect(()=>validateDesignManifestShape({...manifest,mode:'UNKNOWN' as never},[upload],0)).toThrow();
    expect(validateSync(plainToInstance(FinalizeDesignUploadDto,{action:'draft',mediaManifest:empty,draftVersion:0}))).toHaveLength(0);
    expect(validateSync(plainToInstance(FinalizeDesignUploadDto,{action:'draft',mediaManifest:{baseMediaIds:[],items:[]}})).length).toBeGreaterThan(0);
    expect(validateSync(plainToInstance(FinalizeDesignUploadDto,{action:'draft',mediaManifest:{...empty,items}})).length).toBeGreaterThan(0);
    expect(validateSync(plainToInstance(FinalizeDesignUploadDto,{action:'draft',mediaManifest:{...empty,mode:'UNKNOWN'}})).length).toBeGreaterThan(0);
  });
  it('keeps existing finalize and upload DTOs compatible and validates explicit nested shape',()=>{
    expect(validateSync(plainToInstance(FinalizeDesignUploadDto,{action:'draft'}))).toHaveLength(0);
    expect(validateSync(plainToInstance(FinalizeDesignUploadDto,{action:'draft',mediaManifest:manifest,coverIndex:0,draftVersion:0}))).toHaveLength(0);
    expect(validateSync(plainToInstance(FinalizeDesignUploadDto,{mediaManifest:{...manifest,items:[{uploadId:'invalid',viewSlot:'WRONG'}]}})).length).toBeGreaterThan(0);
    expect(validateSync(plainToInstance(InitializeDesignMediaUploadDto,{files:[],manifestEdit:{baseMediaIds:old,retainedMediaIds:[old[1]],draftVersion:0}}))).toHaveLength(0);
    expect(validateSync(plainToInstance(InitializeDesignMediaUploadDto,{files:[],manifestEdit:true})).length).toBeGreaterThan(0);
  });
});
