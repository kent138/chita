'use strict';

// Alfa acquiring for r-prefixed merchant logins.
// Server-only adapter. Not yet mounted in checkout or return routes.
// https://alfabank.ru/sme/payservice/internet-acquiring/docs/documentation-r/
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
 const enabled=env.ALFA_PAYMENTS_ENABLED==='1'&&token.length>0;
 async function request(method,params){
   if(!enabled)throw new Error('Alfa payments disabled');
   let data;
   try{
     const response=await fetchImpl(PRODUCTION_URL+'/'+method,{
       method:'POST',
       redirect:'error',
       headers:{'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'},
       body:new URLSearchParams({token,...params}),
       signal:AbortSignal.timeout(10000)
     });
     if(!response.ok)throw new Error('HTTP failure');
     data=await response.json();
   }catch{throw new Error('Alfa gateway unavailable');}
   if(!data||typeof data!=='object'||(data.errorCode!==undefined&&!integerEquals(data.errorCode,0)))
     throw new Error('Alfa gateway rejected request');
   return data;
 }
 async function register(order){
   validOrder(order);
   const data=await request('register.do',{
     orderNumber:order.orderNumber,amount:String(order.amount),language:'ru',
     returnUrl:RETURN_ORIGIN+'/payment/return',
     failUrl:RETURN_ORIGIN+'/payment/return',
     description:'Заказ интернет-магазина Матрёшка'
   });
   if(typeof data.orderId!=='string'||!UUID.test(data.orderId)||!safePaymentLink(data.formUrl,data.orderId))
     throw new Error('Alfa gateway invalid response');
   return {bankOrderId:data.orderId,paymentUrl:data.formUrl};
 }
 async function status(bankOrderId,order){
   validOrder(order);
   if(typeof bankOrderId!=='string'||!UUID.test(bankOrderId))
     throw new Error('Invalid bank order ID');
   const data=await request('getOrderStatusExtended.do',{orderId:bankOrderId,language:'ru'});
   const money=data.paymentAmountInfo;
   const sameOrder=data.orderNumber===order.orderNumber&&integerEquals(data.amount,order.amount)&&
     (integerEquals(data.currency,810)||integerEquals(data.currency,643));
   const paid=integerEquals(data.errorCode,0)&&sameOrder&&integerEquals(data.orderStatus,2)&&
     integerEquals(data.actionCode,0)&&!!money&&integerEquals(money.depositedAmount,order.amount)&&
     integerEquals(money.refundedAmount,0);
   return {paid};
 }
 return Object.freeze({enabled,register,status});
}
module.exports={createGateway,PRODUCTION_URL};
