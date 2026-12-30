const assert = require('node:assert/strict');
const { loadBrandPosition } = require('../src/finance/brand-position-query');
const { ReconciliationService } = require('../src/finance/reconciliation.service');
const { randomUUID } = require('node:crypto');

module.exports = async function verifyPaidOutRefund({ prisma, balance, sync, refunds, paid, request, only, refundRow, posts, providerRefund, settledJournals, buyer, buyerNotices, simulator, payoutFunding }) {
  const { payoutId, brandId, funding, providerReference, providerId, providerCode, sourceIds, payoutJournalId } = payoutFunding;
  const wallet = async expected => {
    const ledger = await prisma.ledgerAccount.findFirstOrThrow({ where:{code:`BRAND_WALLET:${brandId}`,currency:'NGN'} });
    const position = await loadBrandPosition(prisma,brandId,'NGN');
    for (const amount of [ledger.currentBalance, position.ledgerPosition, position.position]) assert.equal(amount.toFixed(2),expected);
  };
  const payout = async () => {
    const row = await prisma.payout.findUniqueOrThrow({where:{id:payoutId}});
    assert.equal(row.status,'PAID');
    assert.equal(row.providerTransferReference,providerReference);
    assert.equal(row.providerTransferId,providerId);
    assert.equal(row.providerTransferCode,providerCode);
    assert.equal(row.amount.toFixed(2),'20000.00');
    const sources = await prisma.payoutLedgerSourceAllocation.findMany({where:{payoutId},include:{ledgerEntry:{include:{transaction:true}}}});
    assert.deepEqual(sources.map(source=>source.id).sort(),[...sourceIds].sort());
    assert(sources.every(source=>source.ledgerEntry.transaction.referenceId===funding.order.id));
    assert.equal(sources.reduce((sum,source)=>sum.plus(source.amount),row.amount.minus(row.amount)).toFixed(2),'20000.00');
    assert.equal(await prisma.ledgerTransaction.count({where:{referenceType:'Payout',referenceId:payoutId}}),1);
    assert.equal((await prisma.ledgerTransaction.findUniqueOrThrow({where:{id:payoutJournalId}})).type,'PAYOUT_DISBURSED');
  };
  // The payout HTTP shim has already been unwound; all refund traffic must now target only the harness's own loopback server.
  const actualFetch=global.fetch, loopback=`http://127.0.0.1:${simulator.server.address().port}`;
  global.fetch=(input,init)=>{assert.equal(new URL(String(input)).origin,loopback);return actualFetch(input,init);};
  try {
    await payout();
    await wallet('7000.00');
    await sync.syncPaidOrdersByOrderIds([funding.order.id]);
    const receiptWhere={type:'BUYER_RECEIPT',paymentAttemptId:funding.capture.id};
    const receipt=await prisma.financialDocument.findFirstOrThrow({where:receiptWhere});
    assert.equal(receipt.orderId,funding.order.id);
    assert.equal(receipt.grossAmount.toFixed(2),'100000.00');
    assert.deepEqual(receipt.metadataJson.orderIds,[funding.order.id]);
    // Drain earlier synthetic settlements before measuring this exact shopper notice.
    const priorNotices=await prisma.standardOrderRefund.count({where:{status:'SETTLED',buyerNotifiedAt:null}});
    let drained=0;
    while(drained<priorNotices){const sent=await refunds.notifySettled();assert(sent>0);drained+=sent;assert(drained<=priorNotices);}
    assert.equal(drained,priorNotices);
    assert.equal(await refunds.notifySettled(),0);
    const noticeCount=buyerNotices.length;
    const refundId=(await request(funding.order.id,'ADMIN')).id;
    assert.equal((await request(funding.order.id,'ADMIN')).id,refundId);
    const pending=await refundRow(refundId);
    assert.equal(pending.paymentAttemptId,funding.capture.id);
    assert.equal(pending.orderId,funding.order.id);
    await wallet('-20000.00');
    const adj=await prisma.brandBalanceAdjustment.findFirstOrThrow({where:{sourceKey:`standard-order-refund:${refundId}`}});
    assert.equal(adj.brandId,brandId);
    assert.equal(adj.orderId,funding.order.id);
    assert.equal(adj.amount.toFixed(2),'27000.00');
    assert.equal(adj.recoveredAmount.toFixed(2),'7000.00');
    assert.equal((await balance.getDebtSnapshot(brandId)).outstanding,20000);
    await only([refundId]); await refunds.processPending();
    const linked=await refundRow(refundId);
    assert.equal(linked.status,'PROCESSING');
    const remote=providerRefund(linked.providerRefundId);
    assert(remote);
    assert.equal(remote.reference,funding.reference);
    assert.equal(String(remote.transactionId),funding.capture.providerTransactionId);
    assert.equal(remote.amount,10000000);
    assert.equal(remote.currency,'NGN');
    assert.equal(posts(funding.reference),1);
    remote.status='processed';
    const webhook={event:'refund.processed',data:{id:Number(linked.providerRefundId),status:'processed'}};
    assert.equal(await refunds.handleWebhook('PAYSTACK',webhook,'fixture'),true);
    assert.equal((await refundRow(refundId)).status,'SETTLED');
    assert.equal(await settledJournals(refundId),1);
    // A known provider ID remains acknowledged after settlement; replay may not write money again.
    assert.equal(await refunds.handleWebhook('PAYSTACK',webhook,'fixture'),true);
    assert.equal((await refundRow(refundId)).status,'SETTLED');
    assert.equal(await settledJournals(refundId),1);
    await refunds.processPending();
    assert.equal((await refundRow(refundId)).status,'SETTLED');
    assert.equal(await settledJournals(refundId),1);
    assert.equal(posts(funding.reference),1);
    assert.equal(await prisma.standardOrderRefund.count({where:{orderId:funding.order.id}}),1);
    const order=await prisma.order.findUniqueOrThrow({where:{id:funding.order.id}});
    assert.equal(order.paymentStatus,'REFUNDED');
    assert.equal(order.buyerId,buyer);
    assert.equal(order.paymentReference,funding.reference);
    assert.equal((await prisma.escrowHold.findUniqueOrThrow({where:{id:funding.hold.id}})).status,'REFUNDED');
    assert.equal(await prisma.financialDocument.count({where:receiptWhere}),1);
    assert.equal((await prisma.financialDocument.findFirstOrThrow({where:receiptWhere})).id,receipt.id);
    // The production scheduler invokes settled notifications separately from settlement.
    assert.equal(await refunds.notifySettled(),1);
    assert.equal(await refunds.notifySettled(),0);
    assert.deepEqual(buyerNotices.slice(noticeCount).map(x=>[x.recipientId,x.notificationId,x.payload.refundStatus]),[[buyer,refundId,'PROCESSED']]);
    await wallet('-20000.00');
    const later1=await paid({brandId,amount:50000});
    await wallet('-6500.00');
    assert.equal((await balance.getDebtSnapshot(brandId)).outstanding,6500);
    const denied=await prisma.$transaction(tx=>balance.payableFromRelease(tx,{brandId,amount:10000}));
    assert.deepEqual([denied.payable.toFixed(2),denied.withheld.toFixed(2)],['0.00','10000.00']);
    const later2=await paid({brandId,amount:50000});
    await wallet('7000.00');
    assert.equal((await balance.getDebtSnapshot(brandId)).outstanding,0);
    assert.equal((await prisma.brandBalanceAdjustment.findUniqueOrThrow({where:{id:adj.id}})).status,'RECOVERED');
    const recoveries=await prisma.brandBalanceRecovery.findMany({where:{adjustmentId:adj.id}});
    assert.deepEqual(recoveries.map(x=>[x.orderId,x.amount.toFixed(2)]).sort(),[[funding.order.id,'7000.00'],[later1.order.id,'13500.00'],[later2.order.id,'6500.00']].sort());
    const payable=await prisma.$transaction(tx=>balance.payableFromRelease(tx,{brandId,amount:10000}));
    assert.deepEqual([payable.payable.toFixed(2),payable.withheld.toFixed(2)],['7000.00','3000.00']);
    await payout();
    assert.equal(await prisma.payout.count({where:{brandId}}),1);
    const recon=new ReconciliationService(prisma),run={id:randomUUID(),scope:'LEDGER_INTEGRITY',cutoffAt:new Date(Date.now()+1000)};
    for(const [method,id,amount] of [['pagePayouts',payoutId,'20000.00'],['pageBrandPositions',brandId,'7000.00']]){
      let cursor=null, found;
      for(let i=0;i<100;i++){const page=await recon[method](prisma,run,cursor);const matches=page.items.filter(x=>x.referenceId===id&&x.currency==='NGN');assert(matches.length<=1);if(matches.length){found=matches[0];break;}if(!page.nextCursor)break;cursor=page.nextCursor;}
      assert(found); assert.equal(found.status,'MATCHED');assert.equal(found.expectedAmount.toFixed(2),amount);assert.equal(found.actualAmount.toFixed(2),amount);
    }
    return 'FIN01 same actual loopback paid payout and original capture refund trace: one paid transfer, exact refund provider ID and shopper receipt/notice, negative wallet -20000, offset releases -6500 then +7000, three recoveries and matching reconciliation without duplicate financial writes';
  } finally {global.fetch=actualFetch;}
};
