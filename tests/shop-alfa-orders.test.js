'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createPayments,requestHash,transition}=require('../shop-alfa-orders');
const bankId='00dbaf58-b312-74c1-b850-491c0216f21d';
const ref='00dbaf58-b312-74c1-b850-491c0216f21e';
const body={customerName:'Example',customerPhone:'70000000000',deliveryMethod:'Самовывоз',deliveryAddress:'',paymentMethod:'Онлайн',comment:'',quantities:new Map([[12,2]])};
function fakeDatabase(){
 const row={order_id:12,total_price:'123.45',status:'Новый',payment_status:'Ожидает оплаты',public_ref:ref,request_hash:requestHash(body),registration_state:'new',bank_order_id:null,payment_url:null,customer_name:'PRIVATE'};
 const db={row,query:async(sql,args)=>{
   if(sql.startsWith('SELECT a.*'))return {rows:[{...row}]};
   if(sql.includes("SET registration_state='registering'")){
     if(row.registration_state!=='new')return {rowCount:0};
     row.registration_state='registering';return {rowCount:1};
   }
   if(sql.includes("SET registration_state='registered'")){
     row.registration_state='registered';row.bank_order_id=args[1];row.payment_url=args[2];return {rowCount:1};
   }
   if(sql.includes("SET registration_state='review'")){
     row.registration_state='review';return {rowCount:1};
   }
   throw Error('Unexpected query '+sql);
 }};
 return db;
}
test('checkout registers once even when repeated concurrently',async()=>{
 const db=fakeDatabase();let calls=0;
 const bank={register:async(input)=>{
   calls++;assert.equal(input.amount,12345);assert.equal(input.returnRef,ref);
   return {bankOrderId:bankId,paymentUrl:'https://payment.alfabank.ru/?mdOrder='+bankId};
 }};
 const payments=createPayments(db,bank);
 await Promise.all([payments.start(12,body),payments.start(12,body)]);
 const result=await payments.start(12,body);
 assert.equal(calls,1);assert.equal(result.paymentRef,ref);assert.equal(result.paymentStatus,'Ожидает оплаты');assert.ok(result.paymentUrl);
 assert.equal(result.customer_name,undefined);assert.equal(result.request_hash,undefined);
});
test('ambiguous network failure does not create a duplicate bank payment',async()=>{
 const db=fakeDatabase();let calls=0;
 const payments=createPayments(db,{register:async()=>{calls++;throw Error('timeout');}});
 assert.equal((await payments.start(12,body)).paymentUrl,undefined);
 assert.equal(db.row.registration_state,'review');
 await payments.start(12,body);
 assert.equal(calls,1);
});
test('idempotency key replay with changed recipient rejected',async()=>{
 const db=fakeDatabase();
 const p=createPayments(db,{register:async()=>assert.fail('bank called')});
 await assert.rejects(p.start(12,{...body,customerName:'Other'}),e=>e.statusCode===409);
});
test('only verified state transitions are allowed',()=>{
 const order={payment_status:'Ожидает оплаты',status:'Новый'};
 assert.equal(transition({paid:false},order),null);
 assert.equal(transition({paid:true},order),'paid');
 assert.equal(transition({paid:true},{...order,status:'Отменён'}),null);
 assert.equal(transition({paid:true},{...order,payment_status:'Оплачен'}),null);
 assert.equal(transition({cancelled:true},order),'cancelled');
 assert.equal(transition({cancelled:true},{...order,payment_status:'Оплачен'}),null);
 assert.equal(transition({refunded:true},{...order,payment_status:'Оплачен'}),'refunded');
});
