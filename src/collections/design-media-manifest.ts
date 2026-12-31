import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { CollectionStatus, ContentMediaViewSlot, ContentMediaPurpose, FileType, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { BRAND_PERMISSIONS } from '../brands/permissions/brand-permissions';
import { assertBrandPermissionInTransaction } from '../brands/permissions/brand-permission-tx';
import { lockForTransaction } from '../common/transaction-lock.util';
import { assertMediaAdditionAllowed } from '../content-integrity/published-media-policy';
import { normalizeUploadContentType } from '../upload/upload-policy';
import { DESIGN_MAX_MEDIA_COUNT, DesignMediaEditDto, DesignMediaManifestDto } from './dto/create-collection.dto';

type Current = { id:string; ownerId:string; status:string; draftVersion:number; domain:string; deletedAt:Date|null };
type Uploaded = { uploadId:string; file:{id:string;fileType:FileType}; completion:{fileId:string;s3Key:string;actualSize:number;actualMimeType:string;viewSlot?:ContentMediaViewSlot} };
type Integrity = { mediaPurposeForSlot(slot:ContentMediaViewSlot):ContentMediaPurpose; validatePublishableMediaRows(rows:any[],entityLabel:string):unknown };
const invalid=()=>new BadRequestException('Invalid design media manifest');
const stale=()=>new ConflictException('Design media changed. Reopen the editor before retrying.');
const allowed=new Set<string>([CollectionStatus.DRAFT,CollectionStatus.CHANGES_REQUESTED,CollectionStatus.REJECTED,CollectionStatus.FAILED]);
const noDuplicates=(items:readonly string[])=>new Set(items).size===items.length;
const validId=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const validSlot=(value:unknown):value is ContentMediaViewSlot=>Object.values(ContentMediaViewSlot).includes(value as ContentMediaViewSlot);
const validBase=(base:unknown):base is string[]=>Array.isArray(base)&&base.length<=DESIGN_MAX_MEDIA_COUNT&&base.every(validId)&&noDuplicates(base);
const same=(a:readonly string[],b:readonly string[])=>a.length===b.length&&a.every((id,index)=>id===b[index]);

/** Caller must hold the existing content-review target row lock. Exact version and current session
 * are mandatory for this explicit edit, never the legacy same-session stale-version tolerance. */
export async function assertDesignManifestAuthority(tx:Prisma.TransactionClient,current:Current,actorId:string,version:number|undefined,sessionToken?:string,removes=false){
  assertMediaAdditionAllowed(current.status);
  if(current.domain!=='DESIGN'||current.deletedAt||!allowed.has(current.status))
    throw new ConflictException('Withdraw this design from review before changing its media.');
  if(!Number.isSafeInteger(version)||version!==current.draftVersion)throw stale();
  await lockForTransaction(tx,`draft-session-${current.id}`);
  const now=new Date();
  const sessions=await tx.collectionDraftSession.findMany({where:{collectionId:current.id,isActive:true,expiresAt:{gt:now}},
    select:{ownerId:true,sessionToken:true,lastHeartbeatAt:true},orderBy:{lastHeartbeatAt:'desc'},take:2});
  const staleAfter=Math.max(1,parseInt(process.env.DRAFT_SESSION_STALE_MINUTES||'3',10))*60_000;
  if(!Number.isFinite(staleAfter))throw stale();
  const live=sessions.filter(s=>now.getTime()-s.lastHeartbeatAt.getTime()<=staleAfter);
  if(live.length!==1||!sessionToken||live[0].sessionToken!==sessionToken||live[0].ownerId!==actorId)throw stale();
  const brand=await tx.brand.findUnique({where:{ownerId:current.ownerId},select:{id:true}});
  if(!brand)throw new ForbiddenException('Design brand not found');
  await assertBrandPermissionInTransaction(tx,actorId,brand.id,BRAND_PERMISSIONS.CATALOG_WRITE);
  if(removes)await assertBrandPermissionInTransaction(tx,actorId,brand.id,BRAND_PERMISSIONS.CATALOG_DELETE);
  return brand.id;
}

export async function assertDesignManifestInitialization(tx:Prisma.TransactionClient,current:Current,actorId:string,edit:DesignMediaEditDto,uploadCount:number){
  if(!edit||!validBase(edit.baseMediaIds)||!validBase(edit.retainedMediaIds)||!Number.isSafeInteger(uploadCount)||uploadCount<1||
    edit.retainedMediaIds.length+uploadCount>DESIGN_MAX_MEDIA_COUNT||edit.retainedMediaIds.some(id=>!edit.baseMediaIds.includes(id)))throw invalid();
  await assertDesignManifestAuthority(tx,current,actorId,edit.draftVersion,edit.draftSessionToken,edit.retainedMediaIds.length<edit.baseMediaIds.length);
  const rows=await tx.collectionMedia.findMany({where:{collectionId:current.id},select:{id:true},orderBy:[{orderIndex:'asc'},{id:'asc'}]});
  if(!same(rows.map(row=>row.id),edit.baseMediaIds))throw stale();
  return edit.retainedMediaIds.length;
}

export const isEmptyDraftMetadataManifest=(manifest:DesignMediaManifestDto|undefined)=>manifest?.mode==='EMPTY_DRAFT_METADATA_ONLY';

/** This deliberately separate empty state is not permission to remove media.
 * Caller has the existing target row lock; no current cover or DB media row may exist. */
export async function assertEmptyDraftMetadataState(tx:Prisma.TransactionClient,current:Current&{coverMediaId:string|null},actorId:string,version:number|undefined,sessionToken?:string){
  if(current.status!==CollectionStatus.DRAFT||current.coverMediaId!==null)throw stale();
  await assertDesignManifestAuthority(tx,current,actorId,version,sessionToken,false);
  if(await tx.collectionMedia.count({where:{collectionId:current.id}})!==0)throw stale();
}

/** Validate all references and one explicit final cover before any existing media mutation. */
export function validateDesignManifestShape(manifest:DesignMediaManifestDto,completionIds:readonly string[],coverIndex:number|undefined){
  if(isEmptyDraftMetadataManifest(manifest)){
    if(!validBase(manifest.baseMediaIds)||manifest.baseMediaIds.length!==0||!Array.isArray(manifest.items)||manifest.items.length!==0||
      !Array.isArray(completionIds)||completionIds.length!==0||coverIndex!==undefined)throw invalid();
    return {retained:[],uploads:[]};
  }
  if(!manifest||manifest.mode!==undefined||!validBase(manifest.baseMediaIds)||!Array.isArray(manifest.items)||!manifest.items.length||
    manifest.items.length>DESIGN_MAX_MEDIA_COUNT||!Number.isInteger(coverIndex)||coverIndex!<0||coverIndex!>=manifest.items.length||
    !completionIds.every(validId)||!noDuplicates(completionIds))throw invalid();
  const retained:string[]=[],uploads:string[]=[],slots:ContentMediaViewSlot[]=[];
  for(const entry of manifest.items){
    if(!entry||!validSlot(entry.viewSlot)||(entry.mediaId!==undefined)===(entry.uploadId!==undefined))throw invalid();
    if(entry.mediaId!==undefined){if(!validId(entry.mediaId)||!manifest.baseMediaIds.includes(entry.mediaId))throw invalid();retained.push(entry.mediaId);}
    else {if(!validId(entry.uploadId))throw invalid();uploads.push(entry.uploadId);}
    slots.push(entry.viewSlot);
  }
  if(!noDuplicates([...retained,...uploads])||!noDuplicates(slots)||uploads.length!==completionIds.length||
    uploads.some(id=>!completionIds.includes(id)))throw invalid();
  return {retained,uploads};
}

export async function reconcileDesignMediaManifest(tx:Prisma.TransactionClient,current:Current,actorId:string,
  uploaded:Uploaded[],manifest:DesignMediaManifestDto,coverIndex:number|undefined,version:number|undefined,sessionToken:string|undefined,integrity?:Integrity,publish=false){
  if(isEmptyDraftMetadataManifest(manifest))throw invalid(); // Metadata-only mode cannot enter the media mutator.
  if(!integrity)throw new Error('Content integrity service unavailable');
  const shape=validateDesignManifestShape(manifest,uploaded.map(row=>row.uploadId),coverIndex);
  const brandId=await assertDesignManifestAuthority(tx,current,actorId,version,sessionToken,shape.retained.length<manifest.baseMediaIds.length);
  const rows=await tx.collectionMedia.findMany({where:{collectionId:current.id},include:{file:true},orderBy:[{orderIndex:'asc'},{id:'asc'}]});
  if(!same(rows.map(row=>row.id),manifest.baseMediaIds))throw stale();
  const originals=new Map(rows.map(row=>[row.id,row]));
  const byUpload=new Map(uploaded.map(row=>[row.uploadId,row]));
  const newIds=shape.uploads;
  if(newIds.length){
    // Protect freshly verified file identities from concurrent deletion; exact used presigns remain bound to this design/actor.
    await tx.$queryRaw(Prisma.sql`SELECT "_id" FROM "PresignedUpload" WHERE "_id" IN (${Prisma.join(newIds.map(id=>Prisma.sql`${id}::uuid`))}) ORDER BY "_id" FOR SHARE`);
    await tx.$queryRaw(Prisma.sql`SELECT "_id" FROM "FileUpload" WHERE "_id" IN (${Prisma.join(newIds.map(id=>Prisma.sql`${id}::uuid`))}) ORDER BY "_id" FOR SHARE`);
  }
  const [files,presigns,attached]=await Promise.all([
    tx.fileUpload.findMany({where:{id:{in:newIds}}}),
    tx.presignedUpload.findMany({where:{id:{in:newIds}}}),
    tx.collectionMedia.findMany({where:{fileUploadId:{in:newIds}},select:{fileUploadId:true}}),
  ]);
  if(attached.length)throw stale();
  const fileById=new Map(files.map(row=>[row.id,row]));
  const presignById=new Map(presigns.map(row=>[row.id,row]));
  const uniqueFiles=new Set<string>();
  const plan=manifest.items.map((entry,index)=>{
    const saved=entry.mediaId?originals.get(entry.mediaId):undefined;
    const uploadedEntry=entry.uploadId?byUpload.get(entry.uploadId):undefined;
    const file=saved?.file??(entry.uploadId?fileById.get(entry.uploadId):undefined);
    if(!file||file.originalDeletedAt||file.productAttachmentPendingAt||(file.fileType!==FileType.POST_IMAGE&&file.fileType!==FileType.POST_VIDEO)||
      uniqueFiles.has(file.id))throw invalid();
    uniqueFiles.add(file.id);
    if(!saved){
      const presign=entry.uploadId?presignById.get(entry.uploadId):undefined;
      if(!uploadedEntry||uploadedEntry.file.id!==file.id||uploadedEntry.completion.fileId!==file.id||
        file.userId!==actorId||!presign||presign.userId!==actorId||presign.collectionId!==current.id||
        presign.status!=='USED'||presign.s3Key!==uploadedEntry.completion.s3Key||presign.fileType!==file.fileType||
        normalizeUploadContentType(uploadedEntry.completion.actualMimeType)!==file.mimeType||
        !Number.isSafeInteger(uploadedEntry.completion.actualSize)||uploadedEntry.completion.actualSize<1||
        uploadedEntry.completion.actualSize!==file.size||
        (uploadedEntry.completion.viewSlot!==undefined&&uploadedEntry.completion.viewSlot!==entry.viewSlot)||
        presign.viewSlot!==entry.viewSlot)throw invalid();
    }
    return {saved,file,id:saved?.id??randomUUID(),index,slot:entry.viewSlot,purpose:integrity.mediaPurposeForSlot(entry.viewSlot)};
  });
  if(publish)integrity.validatePublishableMediaRows(plan.map(row=>({viewSlot:row.slot,orderIndex:row.index,file:row.file,
    reviewStatus:row.saved?.reviewStatus??'APPROVED'})),'A design');
  const removed=rows.filter(row=>!shape.retained.includes(row.id));
  // All validation complete. Only now mutate references, keeping retained review fields unchanged.
  if(removed.length)await tx.collectionMedia.deleteMany({where:{collectionId:current.id,id:{in:removed.map(row=>row.id)}}});
  if(shape.retained.length)await tx.collectionMedia.updateMany({where:{collectionId:current.id,id:{in:shape.retained}},data:{viewSlot:null}});
  for(const row of plan){
    const data={orderIndex:row.index,viewSlot:row.slot,mediaPurpose:row.purpose};
    if(row.saved)await tx.collectionMedia.update({where:{id:row.id},data});
    else await tx.collectionMedia.create({data:{...data,id:row.id,collectionId:current.id,fileUploadId:row.file.id,
      mediaType:row.file.fileType,reviewStatus:'APPROVED',createdById:actorId,brandId}});
  }
  return {coverMediaId:plan[coverIndex!].id,detached:removed.map(row=>({id:row.fileUploadId,userId:row.file.userId}))};
}
