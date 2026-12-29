'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { CollectionsService } = require('../src/collections/collections.service');
const { CommentsV2Service } = require('../src/commentsv2/commentsv2.service');
const { SavedItemsService } = require('../src/users/saved-items.service');
const { canViewContent } = require('../src/common/content-audience');

// Real disposable engagement and current Clip audience regression.
module.exports = async function verifyShopperEngagementAccess({ prisma }) {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname));
  const [db] = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_duplicate_safe_[a-f0-9]{32}$/.test(db.name));
  const oldFetch = global.fetch;
  let externalCalls = 0;
  global.fetch = async () => { externalCalls++; assert.fail('No network in engagement fixture'); };
  try {
    const owner = randomUUID(), buyer = randomUUID(), foreign = randomUUID(), approved = randomUUID(), brandId = randomUUID();
    const actors = [owner, buyer, foreign, approved];
    await prisma.user.createMany({ data: actors.map(id=>({
      id, username: id, email: id+'@example.invalid', type:id===owner?'BRAND':'REGULAR', status:'ACTIVE',
    })) });
    await prisma.brand.create({data:{id:brandId,ownerId:owner,name:'Synthetic engagement brand',isStoreOpen:true}});
    const makeDesign = async (status,visibility) => {
      const id=randomUUID(), mediaId=randomUUID(), fileId=randomUUID();
      const title='Synthetic engagement '+id, thumbnail='https://example.invalid/synthetic/'+fileId;
      await prisma.collection.create({data:{id,ownerId:owner,domain:'DESIGN',title,status,visibility}});
      await prisma.fileUpload.create({data:{id:fileId,userId:owner,originalName:'synthetic-fixture.jpg',fileName:fileId+'.jpg',
        s3Key:'synthetic/'+fileId,s3Url:thumbnail,fileType:'POST_IMAGE',mimeType:'image/jpeg',size:1,
        processingStatus:'READY',scanStatus:'CLEAN',isPublic:status==='PUBLISHED'&&visibility==='PUBLIC'}});
      await prisma.collectionMedia.create({data:{id:mediaId,collectionId:id,fileUploadId:fileId,mediaType:'POST_IMAGE',orderIndex:0}});
      return {id,mediaId,title,thumbnail};
    };
    const publicDesign=await makeDesign('PUBLISHED','PUBLIC'), privateDesign=await makeDesign('PUBLISHED','PRIVATE'), draft=await makeDesign('DRAFT','PRIVATE');
    const productId=randomUUID(), privateProductId=randomUUID();
    await prisma.product.createMany({data:[productId,privateProductId].map((id,i)=>({
      id,brandId,name:'Synthetic product '+id,price:1000,totalStock:1,isActive:i===0,publicationStatus:i===0?'PUBLISHED':'DRAFT',
      thumbnail:'https://example.invalid/synthetic/'+id,images:[],
    }))});
    for(const [type,id] of [['DESIGN',publicDesign.id],['COLLECTION',publicDesign.id],['COLLECTION_MEDIA',publicDesign.mediaId],['PRODUCT',productId]])
      assert.equal(await canViewContent(prisma,type,id,buyer),true);
    for(const [type,id] of [['DESIGN',privateDesign.id],['COLLECTION',privateDesign.id],['COLLECTION_MEDIA',privateDesign.mediaId],['DESIGN',draft.id],['PRODUCT',privateProductId]]) {
      assert.equal(await canViewContent(prisma,type,id,buyer),false);
      assert.equal(await canViewContent(prisma,type,id,owner),true);
    }
    const notifications=[], events=[];
    const notificationSpy={
      async create(recipientId,type,opts){assert(actors.includes(recipientId));notifications.push({recipientId,type,opts});},
      async createForRecipients(ids,type,opts){for(const recipientId of ids) await this.create(recipientId,type,opts);},
    };
    const commentService=new CommentsV2Service(prisma,{async emitAuthorized(room,event,payload){events.push({room,event,payload});}},notificationSpy);
    const collections=new CollectionsService(prisma,{}, {}, {}, {}, undefined, notificationSpy);
    const saved=new SavedItemsService(prisma);
    const denied=(p)=>assert.rejects(p,error=>[403,404].includes(error.getStatus?.()));
    const actorComments=await commentService.createForTarget('DESIGN',publicDesign.id,buyer,{content:'Synthetic comment <tag>'});
    const reply=await commentService.createForTarget('DESIGN',publicDesign.id,foreign,{content:'Synthetic reply',parentId:actorComments.id});
    assert.equal((await prisma.commentV2.findUniqueOrThrow({where:{id:actorComments.id}})).replyCount,1);
    assert.equal((await prisma.collection.findUniqueOrThrow({where:{id:publicDesign.id}})).commentsCount,2);
    const list=await commentService.listForTarget('DESIGN',publicDesign.id,foreign,{});
    assert.equal(list.items.length,1); assert.equal(list.items[0].id,actorComments.id);
    assert.equal(list.items[0].children[0].id,reply.id);
    assert(!list.items[0].contentSanitized.includes('<tag>'));
    await denied(commentService.softDelete(actorComments.id,foreign));
    await denied(commentService.createForTarget('DESIGN',privateDesign.id,buyer,{content:'Synthetic denied comment'}));
    await denied(commentService.listForTarget('DESIGN',privateDesign.id,undefined,{}));
    assert.equal(await prisma.commentV2.count({where:{targetId:privateDesign.id}}),0);
    await commentService.softDelete(reply.id,owner);
    await Promise.all([commentService.softDelete(actorComments.id,buyer),commentService.softDelete(actorComments.id,buyer)]);
    assert.equal((await prisma.collection.findUniqueOrThrow({where:{id:publicDesign.id}})).commentsCount,0);
    assert.equal((await prisma.commentV2.findUniqueOrThrow({where:{id:actorComments.id}})).replyCount,0);
    assert.equal((await commentService.listForTarget('DESIGN',publicDesign.id,buyer,{})).items.length,0);
    assert.equal(events.filter(x=>x.event==='comment.deleted'&&x.payload.commentId===actorComments.id).length,1);
    assert.equal(notifications.filter(x=>x.type==='COMMENT'&&x.recipientId===owner).length,2);
    assert(notifications.filter(x=>x.type==='COMMENT').every(x=>x.opts.payload.targetId===publicDesign.id));

    const toggle=(id,user,desired)=>collections.toggleMediaThread(id,user,desired);
    const add=await Promise.all([toggle(publicDesign.mediaId,buyer,true),toggle(publicDesign.mediaId,buyer,true)]);
    assert.deepEqual(add.map(x=>x.changed).sort(),[false,true]);
    await toggle(publicDesign.mediaId,foreign,true);
    assert.equal((await prisma.collectionMedia.findUniqueOrThrow({where:{id:publicDesign.mediaId}})).threadsCount,2);
    const remove=await Promise.all([toggle(publicDesign.mediaId,buyer,false),toggle(publicDesign.mediaId,buyer,false)]);
    assert.deepEqual(remove.map(x=>x.changed).sort(),[false,true]);
    assert.equal((await prisma.collectionMedia.findUniqueOrThrow({where:{id:publicDesign.mediaId}})).threadsCount,1);
    assert.equal(await prisma.collectionMediaReaction.count({where:{collectionMediaId:publicDesign.mediaId,userId:foreign}}),1);
    await denied(toggle(privateDesign.mediaId,buyer,true));
    assert.equal(await prisma.collectionMediaReaction.count({where:{collectionMediaId:privateDesign.mediaId}}),0);
    assert.equal(notifications.filter(x=>x.type==='THREAD').length,2);
    assert(notifications.filter(x=>x.type==='THREAD').every(x=>x.recipientId===owner && x.opts.payload.collectionId===publicDesign.id));
    assert(events.every(x=>x.payload.targetId===publicDesign.id));

    const dto=(targetType,targetId)=>({targetType,targetId});
    const key=(userId,targetType,targetId)=>({userId,targetType,targetId});
    const publicTargets=[dto('DESIGN',publicDesign.id),dto('COLLECTION',publicDesign.id),dto('COLLECTION_MEDIA',publicDesign.mediaId),dto('PRODUCT',productId)];
    for(const target of publicTargets){
      const [a,b]=await Promise.all([saved.saveItem(buyer,target),saved.saveItem(buyer,target)]);
      assert.equal(a.id,b.id); await saved.saveItem(foreign,target);
      await denied(saved.saveItem(owner,target));
      await saved.unsaveItem(buyer,target);
      await denied(saved.unsaveItem(buyer,target));
      assert.equal(await prisma.savedItem.count({where:key(foreign,target.targetType,target.targetId)}),1);
      await saved.saveItem(buyer,target); // preserve own reference for visibility-transition check
    }
    const failures=[];
    const mustRejectSave=async(target,label)=>{
      try { await saved.saveItem(buyer,target); failures.push(label+' admitted'); }
      catch(error){ if(![403,404].includes(error.getStatus?.())) throw error; }
    };
    for(const target of [dto('DESIGN',privateDesign.id),dto('COLLECTION',privateDesign.id),dto('COLLECTION_MEDIA',privateDesign.mediaId),dto('DESIGN',draft.id),dto('PRODUCT',privateProductId)])
      await mustRejectSave(target,target.targetType+' initially forbidden');

    // Direct private owner view is lawful but saving own is still disallowed.
    await denied(saved.saveItem(owner,dto('DESIGN',privateDesign.id)));
    const grantId=randomUUID();
    await prisma.collectionAccess.create({data:{id:grantId,collectionId:privateDesign.id,viewerId:approved,state:'APPROVED',grantedBy:owner}});
    assert.equal(await canViewContent(prisma,'DESIGN',privateDesign.id,approved),true);
    await saved.saveItem(approved,dto('DESIGN',privateDesign.id));
    const approvedClip=(await saved.getUserSavedItems(approved)).find(x=>x.targetId===privateDesign.id);
    assert.equal(approvedClip?.title,privateDesign.title);
    assert.equal(approvedClip?.isContentAvailable,true);
    await prisma.collectionAccess.update({where:{id:grantId},data:{state:'REVOKED'}});
    assert.equal(await canViewContent(prisma,'DESIGN',privateDesign.id,approved),false);

    // An existing own bookmark must remain removable but cannot project forbidden content.
    const hiddenMetadata=async(userId,target,label)=>{
      const item=(await saved.getUserSavedItems(userId)).find(x=>x.targetType===target.targetType&&x.targetId===target.targetId);
      const allowedKeys=new Set(['id','userId','targetType','targetId','createdAt','isContentAvailable']);
      if(!item) failures.push(label+' missing removable reference');
      else {
        if(item.isContentAvailable!==false) failures.push(label+' unavailable flag missing');
        if(Object.keys(item).some(key=>!allowedKeys.has(key))) failures.push(label+' non-opaque metadata returned');
      }
    };
    await hiddenMetadata(approved,dto('DESIGN',privateDesign.id),'revoked private access');
    await saved.unsaveItem(approved,dto('DESIGN',privateDesign.id));
    await prisma.collection.update({where:{id:publicDesign.id},data:{visibility:'PRIVATE'}});
    assert.equal(await canViewContent(prisma,'DESIGN',publicDesign.id,buyer),false);
    for(const target of publicTargets.slice(0,3)){
      await hiddenMetadata(buyer,target,target.targetType+' after private');
      await mustRejectSave(target,target.targetType+' replay after private');
    }
    await prisma.product.update({where:{id:productId},data:{isActive:false,publicationStatus:'DRAFT'}});
    assert.equal(await canViewContent(prisma,'PRODUCT',productId,buyer),false);
    await hiddenMetadata(buyer,publicTargets[3],'PRODUCT after unpublish');
    await mustRejectSave(publicTargets[3],'PRODUCT replay after unpublish');
    await prisma.collection.update({where:{id:publicDesign.id},data:{deletedAt:new Date()}});
    for(const target of publicTargets.slice(0,3)){
      await hiddenMetadata(buyer,target,target.targetType+' after deletion');
      await saved.unsaveItem(buyer,target);
      assert.equal(await prisma.savedItem.count({where:key(foreign,target.targetType,target.targetId)}),1);
    }
    await saved.unsaveItem(buyer,publicTargets[3]);
    assert.equal(externalCalls,0);
    assert.deepEqual(failures,[],'Canonical audience must be enforced on Clip admission and hydration');
    return {cases:['actual public design comment/reply/delete authority and counters, private comment denied','actual public media Thread desired-state replay and per-actor removal; private denied','actual per-actor Clip replay/removal; owner denied, canonical private access/draft/deletion and revocation/transition redaction'],externalCalls:0};
  } finally { global.fetch=oldFetch; }
};
