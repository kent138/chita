'use strict';
const express=require('express');
const path=require('path');
const app=express();
app.disable('x-powered-by');
app.use(express.json({limit:'16mb'}));
app.use((req,res,next)=>{
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Permissions-Policy','camera=(),microphone=(),geolocation=()');
  next();
});
// Independent read-only diagnostic on a preview deploy only; never installed on DADA.
if(process.env.VERCEL_ENV==='preview'){
  app.get('/api/diagnostics/live-public-20261130',async(req,res)=>{
    res.set('Cache-Control','no-store');
    const origins=['https://matreshka-chita.ru','https://chita-5949ba.apps.dada-tuda.ru'];
    const paths=['/','/api/config','/api/products?limit=1&page=1','/api/products/facets','/js/app.js'];
    const check=async(origin,p)=>{
      const url=origin+p;
      try{
        const r=await fetch(url,{signal:AbortSignal.timeout(11000),redirect:'follow'});
        const txt=await r.text();
        const info={path:p,status:r.status,finalHost:new URL(r.url).host,bytes:txt.length};
        if(p==='/')info.newDeliveryLink=txt.includes('href="#/delivery"');
        if(p==='/js/app.js')info.newApp=txt.includes('Советы по выбору ткани')&&txt.includes('Заказать по телефону');
        if(p==='/api/config'){
          try{
            const x=JSON.parse(txt);
            Object.assign(info,{databaseReady:x.databaseReady,customerAccountsEnabled:x.customerAccountsEnabled,
              acceptingOrders:x.acceptingOrders,paymentsOnline:x.paymentsOnline,sellerReady:x.sellerReady});
          }catch{info.parse='bad-json'}
        }
        if(p.startsWith('/api/products?')){
          try{
            const x=JSON.parse(txt);
            info.total=x.total;info.sample=Array.isArray(x.items)&&x.items.length?{
              id:x.items[0].id,name:x.items[0].name,
              imageUrl:x.items[0].images?.[0]?.startsWith('/api/media/')?'internal-media':'other-or-missing',
              imagePath:x.items[0].images?.[0]?.startsWith('/api/media/')?x.items[0].images[0]:null
            }:null;
          }catch{info.parse='bad-json'}
        }
        if(p==='/api/products/facets'){
          try{const x=JSON.parse(txt);info.facetKeys=Object.keys(x).slice(0,12)}catch{info.parse='bad-json'}
        }
        return info;
      }catch(e){return {path:p,error:e?.cause?.code||e?.name||'network-error',message:String(e?.message||'').slice(0,100)}}
    };
    const result=await Promise.all(origins.map(async origin=>({
      origin,checks:await Promise.all(paths.map(p=>check(origin,p)))
    })));
    res.json({checks:result});
  });
}
app.use(express.static(path.join(__dirname,'public'),{
  maxAge:'1h',
  setHeaders(res,p){if(/\.html$|\/js\/app\.js$/.test(p))res.setHeader('Cache-Control','no-cache');}
}));

if(process.env.DATABASE_URL || process.env.POSTGRES_URL){
  require('./shop-api')(app);
}else{
  // Catalogue remains online until a separate transactional database is configured.
  app.get('/api/config',(req,res)=>{
    res.set('Cache-Control','no-store');
    res.json({version:'2.1',databaseReady:false,acceptingOrders:false,
      adminConfigured:false,paymentsOnline:false,
      message:'Каталог работает. Для оформления заказов нужна отдельная PostgreSQL-база.'});
  });
  // No transactional DB means no durable brute-force protection. Fail closed:
  // never expose the legacy direct-password admin endpoints.
  app.use('/api/admin',(req,res)=>res.status(503).json({
    error:'Админ-панель будет доступна после подключения отдельной защищённой PostgreSQL-базы.'
  }));
  require('./v2-api')(app);
  const disabled=(req,res)=>res.status(503).json({
    error:'Оформление заказов и личный кабинет будут включены после подключения защищённой базы данных.'
  });
  app.use('/api/auth',disabled);
  app.use('/api/orders',disabled);
  app.use('/api/admin/orders',disabled);
  app.use('/api/products/:id/reviews',disabled);
}
app.use('/api',(req,res)=>res.status(404).json({error:'Неизвестный запрос'}));
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
app.use((err,req,res,next)=>{
  if(err.type==='entity.too.large')return res.status(413).json({error:'Файл слишком большой'});
  console.error('[MATRESHKA-V2]',req.path,err.message);
  const status=Number(err.statusCode);
  res.status(status>=400&&status<=599?status:500).json({
    error:status>=400&&status<=499?err.message:'Не удалось обработать запрос. Попробуйте ещё раз.'
  });
});
const port=process.env.PORT||3000;
if(require.main===module)app.listen(port,()=>console.log('Matreshka v2 listening',port));
module.exports=app;
