'use strict';

// Alfa acquiring for r-prefixed merchant logins.
// Server-only adapter for checkout and return routes.
// https://alfabank.ru/sme/payservice/internet-acquiring/docs/documentation-r/
const {randomBytes,X509Certificate}=require('node:crypto');
const https=require('node:https');
const tls=require('node:tls');
const PRODUCTION_URL='https://payment.alfabank.ru/payment/rest';
const RETURN_ORIGIN='https://matreshka-chita.ru';
const PAYMENT_HOSTS=new Set(['payment.alfabank.ru','pay.alfabank.ru']);
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

// Public root CA from the official Gosuslugi archive, verified against the
// Ministry installer SHA-256. Scope this trust to this HTTPS transport ONLY.
const NUC_ROOT_CA=`-----BEGIN CERTIFICATE-----
MIIFwjCCA6qgAwIBAgICEAAwDQYJKoZIhvcNAQELBQAwcDELMAkGA1UEBhMCUlUx
PzA9BgNVBAoMNlRoZSBNaW5pc3RyeSBvZiBEaWdpdGFsIERldmVsb3BtZW50IGFu
ZCBDb21tdW5pY2F0aW9uczEgMB4GA1UEAwwXUnVzc2lhbiBUcnVzdGVkIFJvb3Qg
Q0EwHhcNMjIwMzAxMjEwNDE1WhcNMzIwMjI3MjEwNDE1WjBwMQswCQYDVQQGEwJS
VTE/MD0GA1UECgw2VGhlIE1pbmlzdHJ5IG9mIERpZ2l0YWwgRGV2ZWxvcG1lbnQg
YW5kIENvbW11bmljYXRpb25zMSAwHgYDVQQDDBdSdXNzaWFuIFRydXN0ZWQgUm9v
dCBDQTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAMfFOZ8pUAL3+r2n
qqE0Zp52selXsKGFYoG0GM5bwz1bSFtCt+AZQMhkWQheI3poZAToYJu69pHLKS6Q
XBiwBC1cvzYmUYKMYZC7jE5YhEU2bSL0mX7NaMxMDmH2/NwuOVRj8OImVa5s1F4U
zn4Kv3PFlDBjjSjXKVY9kmjUBsXQrIHeaqmUIsPIlNWUnimXS0I0abExqkbdrXbX
YwCOXhOO2pDUx3ckmJlCMUGacUTnylyQW2VsJIyIGA8V0xzdaeUXg0VZ6ZmNUr5Y
Ber/EAOLPb8NYpsAhJe2mXjMB/J9HNsoFMBFJ0lLOT/+dQvjbdRZoOT8eqJpWnVD
U+QL/qEZnz57N88OWM3rabJkRNdU/Z7x5SFIM9FrqtN8xewsiBWBI0K6XFuOBOTD
4V08o4TzJ8+Ccq5XlCUW2L48pZNCYuBDfBh7FxkB7qDgGDiaftEkZZfApRg2E+M9
G8wkNKTPLDc4wH0FDTijhgxR3Y4PiS1HL2Zhw7bD3CbslmEGgfnnZojNkJtcLeBH
BLa52/dSwNU4WWLubaYSiAmA9IUMX1/RpfpxOxd4Ykmhz97oFbUaDJFipIggx5sX
ePAlkTdWnv+RWBxlJwMQ25oEHmRguNYf4Zr/Rxr9cS93Y+mdXIZaBEE0KS2iLRqa
OiWBki9IMQU4phqPOBAaG7A+eP8PAgMBAAGjZjBkMB0GA1UdDgQWBBTh0YHlzlpf
BKrS6badZrHF+qwshzAfBgNVHSMEGDAWgBTh0YHlzlpfBKrS6badZrHF+qwshzAS
BgNVHRMBAf8ECDAGAQH/AgEEMA4GA1UdDwEB/wQEAwIBhjANBgkqhkiG9w0BAQsF
AAOCAgEAALIY1wkilt/urfEVM5vKzr6utOeDWCUczmWX/RX4ljpRdgF+5fAIS4vH
tmXkqpSCOVeWUrJV9QvZn6L227ZwuE15cWi8DCDal3Ue90WgAJJZMfTshN4OI8cq
W9E4EG9wglbEtMnObHlms8F3CHmrw3k6KmUkWGoa+/ENmcVl68u/cMRl1JbW2bM+
/3A+SAg2c6iPDlehczKx2oa95QW0SkPPWGuNA/CE8CpyANIhu9XFrj3RQ3EqeRcS
AQQod1RNuHpfETLU/A2gMmvn/w/sx7TB3W5BPs6rprOA37tutPq9u6FTZOcG1Oqj
C/B7yTqgI7rbyvox7DEXoX7rIiEqyNNUguTk/u3SZ4VXE2kmxdmSh3TQvybfbnXV
4JbCZVaqiZraqc7oZMnRoWrXRG3ztbnbes/9qhRGI7PqXqeKJBztxRTEVj8ONs1d
WN5szTwaPIvhkhO3CO5ErU2rVdUr89wKpNXbBODFKRtgxUT70YpmJ46VVaqdAhOZ
D9EUUn4YaeLaS8AjSF/h7UkjOibNc4qVDiPP+rkehFWM66PVnP1Msh93tc+taIfC
EYVMxjh8zNbFuoc7fzvvrFILLe7ifvEIUqSVIC/AzplM/Jxw7buXFeGP1qVCBEHq
391d/9RAfaZ12zkwFsl+IKwE/OZxW8AHa9i1p4GO0YSNuczzEm4=
-----END CERTIFICATE-----`;
const NUC_ROOT_SHA256='D26D2D0231B7C39F92CC738512BA54103519E4405D68B5BD703E9788CA8ECF31';
const nucRoot=new X509Certificate(NUC_ROOT_CA);
if(!nucRoot.ca||nucRoot.fingerprint256.replace(/:/g,'')!==NUC_ROOT_SHA256||
   !nucRoot.checkIssued(nucRoot)||!nucRoot.verify(nucRoot.publicKey))
 throw new Error('Invalid bundled NUC root CA');
const BANK_CA=[...(typeof tls.getCACertificates==='function'?tls.getCACertificates('default'):tls.rootCertificates),NUC_ROOT_CA];
function createBankFetch(requestImpl=https.request){
 return async function bankFetch(url,options){
   // No redirects, arbitrary origins, custom endpoints, or TLS bypass.
   if(!['register.do','getOrderStatusExtended.do'].some(method=>url===PRODUCTION_URL+'/'+method)||
     options.method!=='POST'||options.redirect!=='manual')
     throw new Error('Unsupported bank request');
   const body=options.body.toString();
   return new Promise((resolve,reject)=>{
     const req=requestImpl(url,{
       method:'POST',headers:{...options.headers,'Content-Length':Buffer.byteLength(body)},
       ca:BANK_CA, rejectUnauthorized:true,checkServerIdentity:tls.checkServerIdentity,
       minVersion:'TLSv1.2',agent:false,signal:options.signal
     },res=>{
       const status=res.statusCode;
       if(status<200||status>=300){
         res.destroy();
         resolve({ok:false,status});
         return;
       }
       let size=0;
       const chunks=[];
       res.on('error',reject);
       res.on('aborted',()=>reject(new Error('Bank response aborted')));
       res.on('data',chunk=>{
         size+=chunk.length;
         if(size>1024*1024){
           reject(new Error('Bank response exceeds limit'));
           res.destroy();
         }else chunks.push(chunk);
       });
       res.on('end',()=>resolve({ok:true,status,json:async()=>JSON.parse(Buffer.concat(chunks).toString('utf8'))}));
     });
     req.on('error',reject);
     req.end(body);
   });
 };
}
const bankFetch=createBankFetch();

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
function createGateway({env=process.env,fetchImpl=bankFetch}={}){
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
module.exports={createGateway,PRODUCTION_URL,createBankFetch};
