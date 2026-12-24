'use strict';
const {ready}=require('./shop-db');
const auth=require('./shop-auth');
const cloudAccounts=require('./shop-cloud-accounts');
const catalog=require('./shop-catalog');
const orders=require('./shop-orders');
const alfa=require('./shop-alfa-orders');
function sellerReady(){
  const name=String(process.env.SELLER_LEGAL_NAME||'').trim();
  const ogrn=String(process.env.SELLER_OGRN||'').replace(/\D/g,'');
  const inn=String(process.env.SELLER_INN||'').replace(/\D/g,'');
  const address=String(process.env.SELLER_LEGAL_ADDRESS||'').trim();
  const contact=String(process.env.SELLER_CONTACT||'').trim();
  return name.length>5 && ([13,15].includes(ogrn.length) || [10,12].includes(inn.length)) && address.length>10 && contact.length>5;
}
// The merchandise DB currently resides at Supabase eu-north-1 (Sweden).
// Never accept customer PII or orders into this DB, even if a launch flag
// is accidentally changed. An independent Russian account DB is separate.
function catalogDatabaseCanStoreBuyerData(){
  if(process.env.DB_SCHEMA_MANAGED==='1') return false;
  const url=String(process.env.DATABASE_URL||process.env.POSTGRES_URL||'');
  try {
    const host=new URL(url).hostname.toLowerCase();
    if(host.endsWith('.pooler.supabase.com')||host.endsWith('.supabase.co'))
      return false;
  }catch{}
  return process.env.DATA_LOCALIZATION_REVIEWED==='1';
}
function personalDataEnabled(){
  return catalogDatabaseCanStoreBuyerData() && sellerReady();
}
// The free Russian PHP/MySQL identity service is never enabled until its
// HTTPS endpoint and handling of buyer data have been independently approved.
function externalAccountsUrl(){
  if(process.env.ACCOUNT_REGISTRATION_ENABLED!=='1'
    ||process.env.ACCOUNT_DATA_LOCATION_CONFIRMED!=='RU'
    ||process.env.ACCOUNT_PRIVACY_POLICY_APPROVED!=='1')return '';
  try{
    const url=new URL(String(process.env.RU_ACCOUNT_API_URL||''));
    if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)
      return '';
    return url.toString();
  }catch{return '';}
}
function ordersEnabled(){
  return catalogDatabaseCanStoreBuyerData() && process.env.SHOP_OPEN==='1' &&
    String(process.env.JWT_SECRET||'').length>=32 &&
    String(process.env.ADMIN_PASSWORD||'').length>=12 && sellerReady();
}
function bankRoutesAllowed(){return catalogDatabaseCanStoreBuyerData()&&sellerReady();}
function onlineAllowed(){return ordersEnabled()&&alfa.enabled();}
function register(app){
  app.use('/api',(req,res,next)=>{
    if(['POST','PUT','PATCH','DELETE'].includes(req.method)){
      const o=req.get('Origin');
      if(o){
        try{if(new URL(o).host!==req.get('host'))return res.status(403).json({error:'Запрос с другого сайта запрещён'});}
        catch{return res.status(403).json({error:'Некорректный источник запроса'});}
      }
    }
    next();
  });
  // Keep private shopper and administrator responses out of intermediary caches.
  app.use(['/api/auth','/api/admin','/api/orders','/api/b2b','/api/feedback','/api/subscribe'],(req,res,next)=>{
    res.set('Cache-Control','no-store');
    next();
  });
  app.get('/api/config',async(req,res)=>{
    try{
      await ready();
      const secretOk=String(process.env.JWT_SECRET||'').length>=32;
      const adminOk=String(process.env.ADMIN_PASSWORD||'').length>=12;
      const readyForOrders=ordersEnabled();
      const cloudAccountApiBase=externalAccountsUrl();
      const cloudAccountsEnabled=!!cloudAccountApiBase || (
        cloudAccounts.open() && await cloudAccounts.ready().then(()=>true).catch(()=>false)
      );
      res.set('Cache-Control','no-store');
      res.json({version:'2.1',databaseReady:true,acceptingOrders:readyForOrders,
        adminConfigured:adminOk && secretOk,customerAccountsEnabled:personalDataEnabled(),cloudAccountsEnabled,cloudAccountApiBase,sellerReady:sellerReady(),seller:sellerReady()?{name:process.env.SELLER_LEGAL_NAME,ogrn:process.env.SELLER_OGRN||'',inn:process.env.SELLER_INN||'',address:process.env.SELLER_LEGAL_ADDRESS,contact:process.env.SELLER_CONTACT}:null,paymentMethods:onlineAllowed()?[alfa.METHOD]:['При получении','Согласовать с магазином'],
        paymentsOnline:onlineAllowed(),shippingPrice:'Уточняется магазином при подтверждении'});
    }catch(e){
      console.error('[SHOP-BOOT]',e.message);
      res.status(503).json({databaseReady:false,acceptingOrders:false,error:'Подключение отдельной базы ещё не завершено'});
    }
  });
  app.use('/api',async(req,res,next)=>{
    try{await ready();next();}
    catch(e){console.error('[SHOP-DATABASE]',e.message);res.status(503).json({error:'База магазина временно недоступна'});}
  });
  // Buyers' personal data must stay off until the merchant has confirmed
  // a lawful hosting/location and approved the legal identity and privacy policy.
  const noPersonalData=(req,res)=>res.status(503).json({
    error:'Регистрация и приём персональных данных покупателей пока отключены.'
  });
  app.use('/api/auth',(req,res,next)=>{
    if(!personalDataEnabled())return noPersonalData(req,res);
    next();
  });
  for(const route of ['/api/b2b','/api/feedback','/api/subscribe']){
    app.post(route,(req,res,next)=>{
      if(!personalDataEnabled())return noPersonalData(req,res);
      next();
    });
  }
  app.post('/api/products/:id/reviews',(req,res,next)=>{
    if(!personalDataEnabled())return noPersonalData(req,res);
    next();
  });
  cloudAccounts.register(app);
  auth.register(app);
  catalog.register(app);
  app.post('/api/orders',(req,res,next)=>{
    if(!ordersEnabled())return res.status(503).json({error:'Приём заказов ещё не включён: проверьте данные продавца, базу и настройки запуска'});
    next();
  });
  orders.register(app,{onlineAllowed,bankRoutesAllowed});
  let checking=false;
  const reconcile=async()=>{
    if(checking||!bankRoutesAllowed())return;
    checking=true;
    try{await ready();await orders.payments.batch();}
    catch{console.error('[SHOP-ALFA] reconciliation unavailable');}
    finally{checking=false;}
  };
  // Opt-in, one read-only probe per server start, only while checkout is closed.
  // No response payloads, merchant credentials or error details enter logs.
  if(process.env.ALFA_PREFLIGHT==='1'){
    if(process.env.SHOP_OPEN==='0'&&process.env.ALFA_PAYMENTS_ENABLED==='0'){
      const bank=require('./shop-alfa-gateway').createGateway();
      bank.preflight().then(result=>console.log('[ALFA-PREFLIGHT]',result))
        .catch(()=>console.log('[ALFA-PREFLIGHT] gateway_unavailable'));
    }else console.log('[ALFA-PREFLIGHT] skipped_checkout_not_closed');
  }
  const timer=setInterval(reconcile,60000);
  timer.unref();

}
module.exports=register;

