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
  assert.equal(opts.redirect,'manual');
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

test('preflight uses only non-mutating lookup even with payments disabled',async()=>{
 const env={ALFA_API_LOGIN:'r-example-api',ALFA_API_PASSWORD:'fake-only',ALFA_PAYMENTS_ENABLED:'0'};
 const gateway=createGateway({env,fetchImpl:stub({errorCode:'6'},(url,opts)=>{
  assert.equal(url,PRODUCTION_URL+'/getOrderStatusExtended.do');
  assert.equal(opts.method,'POST');
  assert.equal(opts.body.get('userName'),env.ALFA_API_LOGIN);
  assert.equal(opts.body.get('password'),env.ALFA_API_PASSWORD);
  assert.match(opts.body.get('orderNumber'),/^mtr-check-[a-f0-9]{24}$/);
  assert.equal(opts.body.has('amount'),false);
 })});
 assert.equal(gateway.enabled,false);
 assert.equal(await gateway.preflight(),'lookup_not_found_expected');
});
test('preflight will not use token, test login or missing credentials',async()=>{
 for(const env of [{ALFA_PAYMENT_TOKEN:'fake'},{ALFA_API_LOGIN:'test-api',ALFA_API_PASSWORD:'fake'},{ALFA_API_LOGIN:'r-example-api'}]){
  let calls=0;
  const bank=createGateway({env,fetchImpl:async()=>{calls++;throw Error('network');}});
  assert.equal(await bank.preflight(),'missing_production_api_credentials');
  assert.equal(calls,0);
 }
});
test('preflight returns fixed diagnostics only, never bank message or identifiers',async()=>{
 const env={ALFA_API_LOGIN:'r-example-api',ALFA_API_PASSWORD:'fake-only'};
 for(const [code,expected] of [[5,'access_denied_or_password_change_required'],[0,'unexpected_bank_response'],[7,'unexpected_bank_response']]){
  const bank=createGateway({env,fetchImpl:stub({errorCode:code,errorMessage:'private response'})});
  assert.equal(await bank.preflight(),expected);
 }
 const bank=createGateway({env,fetchImpl:async()=>{throw Error('private response');}});
 assert.equal(await bank.preflight(),'gateway_unavailable');
});

test('preflight reports sanitized TLS and network failure codes',async()=>{
 const env={ALFA_API_LOGIN:'r-example-api',ALFA_API_PASSWORD:'fake-only'};
 for(const [code,expected] of [['UNABLE_TO_VERIFY_LEAF_SIGNATURE','gateway_tls_UNABLE_TO_VERIFY_LEAF_SIGNATURE'],['ECONNRESET','gateway_network_ECONNRESET'],['private value','gateway_unavailable']]){
  const bank=createGateway({env,fetchImpl:async()=>{throw Object.assign(Error('private bank request'),{cause:{code}});}});
  assert.equal(await bank.preflight(),expected);
 }
});
test('preflight distinguishes HTTP failures, rejects redirects and never logs response body',async()=>{
 const env={ALFA_API_LOGIN:'r-example-api',ALFA_API_PASSWORD:'fake-only'};
 for(const code of [301,401,403,404,500,503]){
  let calls=0;
  const bank=createGateway({env,fetchImpl:async(url,opts)=>{
   calls++;
   assert.equal(opts.redirect,'manual');
   return {ok:false,status:code,json:async()=>assert.fail('body parsed')};
  }});
  assert.equal(await bank.preflight(),'gateway_http_'+code);
  assert.equal(calls,1);
 }
 const bank=createGateway({env,fetchImpl:async()=>({ok:true,json:async()=>{throw Error('private bank data');}})});
 assert.equal(await bank.preflight(),'gateway_invalid_json');
});

test('bank transport trusts the verified CA only for fixed bank endpoints, with strict TLS',async()=>{
 const {EventEmitter}=require('node:events');
 const {X509Certificate}=require('node:crypto');
 const tls=require('node:tls');
 const {createBankFetch}=require('../shop-alfa-gateway');
 let calls=0;
 const transport=createBankFetch((url,opts,callback)=>{
  calls++;
  assert.equal(url,PRODUCTION_URL+'/getOrderStatusExtended.do');
  assert.equal(opts.rejectUnauthorized,true);
  assert.equal(opts.checkServerIdentity,tls.checkServerIdentity);
  assert.equal(opts.minVersion,'TLSv1.2');
  assert.equal(opts.agent,false);
  const ca=new X509Certificate(opts.ca.at(-1));
  assert.equal(ca.fingerprint256.replace(/:/g,''),'D26D2D0231B7C39F92CC738512BA54103519E4405D68B5BD703E9788CA8ECF31');
  const req=new EventEmitter();
  req.end=body=>{
   assert.match(body,/orderNumber=mtr-check-/);
   assert.equal(opts.headers['Content-Length'],Buffer.byteLength(body));
   const res=new EventEmitter();
   res.statusCode=200;
   callback(res);
   res.emit('data',Buffer.from('{"errorCode":"6"}'));
   res.emit('end');
  };
  return req;
 });
 const gateway=createGateway({env:{ALFA_API_LOGIN:'r-example-api',ALFA_API_PASSWORD:'fake-only'},fetchImpl:transport});
 assert.equal(await gateway.preflight(),'lookup_not_found_expected');
 assert.equal(calls,1);
 await assert.rejects(transport('https://example.com/payment/rest/register.do',{method:'POST',redirect:'manual'}),/Unsupported/);
 assert.equal(calls,1);
});

test('native bank transport itself never follows a redirect',async()=>{
 const {EventEmitter}=require('node:events');
 const {createBankFetch}=require('../shop-alfa-gateway');
 let calls=0,destroyed=false;
 const transport=createBankFetch((url,opts,callback)=>{
  calls++;
  const req=new EventEmitter();
  req.end=()=>{
   const res=new EventEmitter();
   res.statusCode=302;
   res.destroy=()=>{destroyed=true;};
   callback(res);
  };
  return req;
 });
 const gateway=createGateway({env:{ALFA_API_LOGIN:'r-example-api',ALFA_API_PASSWORD:'fake-only'},fetchImpl:transport});
 assert.equal(await gateway.preflight(),'gateway_http_302');
 assert.equal(calls,1);
 assert.equal(destroyed,true);
});
