'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createGateway,PRODUCTION_URL}=require('../shop-alfa-gateway');
const env={ALFA_PAYMENTS_ENABLED:'1',ALFA_PAYMENT_TOKEN:'fake-local-test-token'};
const expected={orderNumber:'mtr-123',amount:12345};
const id='00dbaf58-b312-74c1-b850-491c0216f21d';
const paymentUrl='https://payment.alfabank.ru/payment/merchants/ecom2/payment_ru.html?mdOrder='+id;
const status={errorCode:'0',orderNumber:expected.orderNumber,orderStatus:2,actionCode:0,amount:12345,currency:'810',paymentAmountInfo:{depositedAmount:12345,refundedAmount:0}};
function stub(response,check=()=>{}){
 return async(url,options)=>{check(url,options);return {ok:true,json:async()=>response};};
}
test('disabled by default, no network access',async()=>{
 const gateway=createGateway({env:{},fetchImpl:()=>assert.fail('network called')});
 assert.equal(gateway.enabled,false);
 await assert.rejects(gateway.register(expected),/disabled/);
});
test('register sends trusted amount and return URL via POST',async()=>{
 const gateway=createGateway({env,fetchImpl:stub({orderId:id,formUrl:paymentUrl},(url,opts)=>{
  assert.equal(url,PRODUCTION_URL+'/register.do');
  assert.equal(opts.method,'POST');
  assert.equal(opts.redirect,'error');
  assert.equal(opts.body.get('token'),env.ALFA_PAYMENT_TOKEN);
  assert.equal(opts.body.get('amount'),'12345');
  assert.equal(opts.body.get('orderNumber'),'mtr-123');
  assert.equal(opts.body.get('returnUrl'),'https://matreshka-chita.ru/payment/return');
 })});
 assert.deepEqual(await gateway.register(expected),{bankOrderId:id,paymentUrl});
});
test('rejects unsafe redirect target',async()=>{
 const gateway=createGateway({env,fetchImpl:stub({orderId:id,formUrl:'https://example.com/pay'})});
 await assert.rejects(gateway.register(expected),/invalid response/);
});
test('positive status verified against stored order',async()=>{
 const gateway=createGateway({env,fetchImpl:stub(status,(url,opts)=>{
  assert.equal(url,PRODUCTION_URL+'/getOrderStatusExtended.do');
  assert.equal(opts.body.get('orderId'),id);
 })});
 assert.equal((await gateway.status(id,expected)).paid,true);
});
for(const [name,change] of Object.entries({unpaid:{orderStatus:0},hold:{orderStatus:1},wrongAmount:{amount:12346},wrongOrder:{orderNumber:'other'},wrongCurrency:{currency:'978'},refunded:{paymentAmountInfo:{depositedAmount:12345,refundedAmount:5}},missingDeposited:{paymentAmountInfo:{}}})){
 test('never accepts '+name,async()=>{
  const gateway=createGateway({env,fetchImpl:stub({...status,...change})});
  assert.equal((await gateway.status(id,expected)).paid,false);
 });
}
test('does not expose bank error details',async()=>{
 const gateway=createGateway({env,fetchImpl:stub({errorCode:'5',errorMessage:'fake-local-test-token'})});
 await assert.rejects(gateway.register(expected),e=>!e.message.includes(env.ALFA_PAYMENT_TOKEN));
});
test('API credentials let background check recover by order number without a token',async()=>{
 const env={ALFA_API_LOGIN:'example-api',ALFA_API_PASSWORD:'local-only-fake'};
 const gateway=createGateway({env,fetchImpl:stub(status,(url,opts)=>{
  assert.equal(opts.body.get('userName'),'example-api');
  assert.equal(opts.body.get('password'),'local-only-fake');
  assert.equal(opts.body.get('orderNumber'),expected.orderNumber);
  assert.equal(opts.body.has('token'),false);
 })});
 assert.equal(gateway.enabled,false);
 assert.equal((await gateway.status(null,expected)).paid,true);
});
test('passes an opaque return reference for matching a payment',async()=>{
 const gateway=createGateway({env,fetchImpl:stub({orderId:id,formUrl:paymentUrl},(url,opts)=>{
  assert.equal(opts.body.get('returnUrl'),'https://matreshka-chita.ru/payment/return?ref='+id);
  assert.equal(opts.body.get('failUrl'),opts.body.get('returnUrl'));
 })});
 await gateway.register({...expected,returnRef:id});
});
