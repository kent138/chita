'use strict';

// Alfa acquiring for r-prefixed merchant logins.
// Server-only adapter for checkout and return routes.
// https://alfabank.ru/sme/payservice/internet-acquiring/docs/documentation-r/
const {randomBytes}=require('node:crypto');
const PRODUCTION_URL='https://payment.alfabank.ru/payment/rest';
const RETURN_ORIGIN='https://matreshka-chita.ru';
const PAYMENT_HOSTS=new Set(['payment.alfabank.ru','pay.alfabank.ru']);
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function validOrder({orderNumber,amount}={}){
 if(typeof orderNumber!=='string'||!/^[a-z0-9_-]{1,36}$/i.test(orderNumber)||
    !Number.isSafeInteger(amount)||amount<1||amount>20000000)
   throw new Error('Invalid shop order');
}
function safePaymentLink(value,orderId){
 try{
   const url=new URL(value);
   return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&
     PAYMENT_HOSTS.has(url.hostname)&&url.searchParams.get('mdOrder')===orderId;
 }catch{return false;}
}
function integerEquals(value,expected){
 return (typeof value==='number'||(typeof value==='string'&&/^\d+$/.test(value)))&&
   Number.isSafeInteger(Number(value))&&Number(value)===expected;
}
function createGateway({env=process.env,fetchImpl=globalThis.fetch}={}){
 const token=String(env.ALFA_PAYMENT_TOKEN||'').trim();
 const userName=String(env.ALFA_API_LOGIN||'').trim();
 const password=String(env.ALFA_API_PASSWORD||'');
 const credentials=userName.endsWith('-api')&&password.length>0;
 const configured=credentials||token.length>0;
 const enabled=env.ALFA_PAYMENTS_ENABLED==='1'&&configured;
 const auth=credentials?{userName,password}:{token};
 // Diagnostics are intentionally restricted to fixed labels and numeric HTTP
 // status. Never expose raw errors, response bodies, headers, or credentials.
 function networkDiagnostic(e){
   const code=e?.cause?.code||e?.code;
   const tlsCodes=new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE','UNABLE_TO_GET_ISSUER_CERT','UNABLE_TO_GET_ISSUER_CERT_LOCALLY','SELF_SIGNED_CERT_IN_CHAIN','DEPTH_ZERO_SELF_SIGNED_CERT','CERT_HAS_EXPIRED','CERT_NOT_YET_VALID','ERR_TLS_CERT_ALTNAME_INVALID','CERT_UNTRUSTED']);
   if(tlsCodes.has(code))return 'gateway_tls_'+code;
   if(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(code))return 'gateway_network_'+code;
   if(e?.name==='TimeoutError'||e?.name==='AbortError')return 'gateway_timeout';
   return 'gateway_unavailable';
 }
 function unavailable(diagnostic){return Object.assign(new Error('Alfa gateway unavailable'),{diagnostic});}
 async function request(method,params,{allowBankError=false}={}){
   if(!configured)throw new Error('Alfa payments disabled');
   let response,data;
   try{
     response=await fetchImpl(PRODUCTION_URL+'/'+method,{
       method:'POST',
       redirect:'manual',
       headers:{'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'},
       body:new URLSearchParams({...auth,...params}),
       signal:AbortSignal.timeout(10000)
     });
   }catch(e){throw unavailable(networkDiagnostic(e));}
   // Never follow redirects, including same-origin redirects.
   if(!response.ok){
     const code=response.status;
     throw unavailable(Number.isInteger(code)&&code>=300&&code<=599?'gateway_http_'+code:'gateway_http_failure');
   }
   try{data=await response.json();}
   catch{throw unavailable('gateway_invalid_json');}
   if(!data||typeof data!=='object'||Array.isArray(data)||(!allowBankError&&data.errorCode!==undefined&&!integerEquals(data.errorCode,0)))
     throw new Error('Alfa gateway rejected request');
   return data;
 }
 async function register(order){
   if(!enabled)throw new Error('Alfa payments disabled');
   validOrder(order);
   const ref=order.returnRef;
   if(ref!==undefined&&(!UUID.test(ref)||typeof ref!=='string'))throw new Error('Invalid return reference');
   const returnUrl=RETURN_ORIGIN+'/payment/return'+(ref?'?ref='+encodeURIComponent(ref):'');
   const data=await request('register.do',{
     orderNumber:order.orderNumber,amount:String(order.amount),language:'ru',
     returnUrl,failUrl:returnUrl,
     description:'Заказ интернет-магазина Матрёшка'
   });
   if(typeof data.orderId!=='string'||!UUID.test(data.orderId)||!safePaymentLink(data.formUrl,data.orderId))
     throw new Error('Alfa gateway invalid response');
   return {bankOrderId:data.orderId,paymentUrl:data.formUrl};
 }
 async function status(bankOrderId,order){
   validOrder(order);
   if(bankOrderId!==null&&(typeof bankOrderId!=='string'||!UUID.test(bankOrderId)))
     throw new Error('Invalid bank order ID');
   if(bankOrderId===null&&!credentials)throw new Error('Order number lookup requires API credentials');
   const data=await request('getOrderStatusExtended.do',{...(bankOrderId?{orderId:bankOrderId}:{orderNumber:order.orderNumber}),language:'ru'});
   const money=data.paymentAmountInfo;
   const sameOrder=data.orderNumber===order.orderNumber&&integerEquals(data.amount,order.amount)&&
     (integerEquals(data.currency,810)||integerEquals(data.currency,643));
   const paid=integerEquals(data.errorCode,0)&&sameOrder&&integerEquals(data.orderStatus,2)&&
     integerEquals(data.actionCode,0)&&!!money&&integerEquals(money.depositedAmount,order.amount)&&
     integerEquals(money.refundedAmount,0);
   const success=integerEquals(data.errorCode,0)&&sameOrder;
   const cancelled=success&&integerEquals(data.orderStatus,3)&&!!money&&integerEquals(money.depositedAmount,0)&&integerEquals(money.refundedAmount,0);
   const refunded=success&&integerEquals(data.orderStatus,4)&&!!money&&integerEquals(money.depositedAmount,order.amount)&&integerEquals(money.refundedAmount,order.amount);
   return {paid,cancelled,refunded};
 }
 // Read-only diagnostic: intentionally look up a fresh, nonexistent order.
 // Never register, deposit, refund or return arbitrary bank data to callers.
 async function preflight(){
   if(!credentials||!userName.startsWith('r-'))return 'missing_production_api_credentials';
   try{
     const data=await request('getOrderStatusExtended.do',{
       orderNumber:'mtr-check-'+randomBytes(12).toString('hex'),language:'ru'
     },{allowBankError:true});
     if(integerEquals(data.errorCode,6))return 'lookup_not_found_expected';
     if(integerEquals(data.errorCode,5))return 'access_denied_or_password_change_required';
     return 'unexpected_bank_response';
   }catch(e){return e?.diagnostic||'gateway_unavailable';}
 }
 return Object.freeze({enabled,configured,canLookupByNumber:credentials,register,status,preflight});
}
module.exports={createGateway,PRODUCTION_URL};
