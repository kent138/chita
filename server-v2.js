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
    // Read-only complete catalogue and authorization smoke checks.
    const deep=async()=>{
      const origin=origins[0],fetchPublic=async p=>{
        const r=await fetch(origin+p,{signal:AbortSignal.timeout(11000)});
        if(!r.ok)throw new Error(p+': HTTP '+r.status);
        return r.json();
      };
      try{
        const pages=await Promise.all([1,2,3].map(p=>fetchPublic('/api/products?limit=48&page='+p)));
        const items=pages.flatMap(x=>x.items||[]);
        const normalized=new Map(),dupes=[];
        for(const p of items){
          const n=String(p.name||'').toLowerCase().replace(/ё/g,'е').replace(/[^а-яa-z0-9]/g,'');
          if(normalized.has(n))dupes.push([normalized.get(n),p.id]);
          else normalized.set(n,p.id);
        }
        const bad=items.filter(p=>!p.id||!p.name||!Number.isFinite(Number(p.price))||Number(p.price)<=0||
          !Number.isFinite(Number(p.stock))||Number(p.stock)<0||!Array.isArray(p.images)||!p.images.length);
        const imageHosts={};
        for(const p of items){
          let key='missing';
          const src=p.images?.[0]||'';
          if(src.startsWith('/api/media/'))key='DADA PostgreSQL media';
          else if(src.startsWith('data:'))key='inline data';
          else if(src.startsWith('https://')||src.startsWith('http://')){
            try{key=new URL(src).hostname}catch{key='bad-url'}
          }else if(src)key='relative';
          imageHosts[key]=(imageHosts[key]||0)+1;
        }
        const nameDuplicates=dupes.slice(0,15).map(([first,second])=>{
          const match=items.find(p=>p.id===second);
          return {first,second,name:match?.name};
        });
        const picks=[items[0],items[Math.floor(items.length/2)],items[items.length-1]].filter(Boolean);
        const imageChecks=await Promise.all(picks.map(async p=>{
          const url=p.images?.[0]||'';
          if(!url.startsWith('/api/media/'))return {id:p.id,status:'nonlocal-image'};
          try{
            const r=await fetch(origin+url,{signal:AbortSignal.timeout(11000)});
            const bytes=(await r.arrayBuffer()).byteLength;
            return {id:p.id,http:r.status,mediaType:r.headers.get('content-type'),bytes};
          }catch(e){return {id:p.id,error:String(e.message).slice(0,100)}}
        }));
        const externalPicks=items.filter(p=>{
          try{return new URL(p.images?.[0]||'').hostname==='ex0ufy6krlzqklgl.public.blob.vercel-storage.com'}
          catch{return false}
        });
        const selected=[externalPicks[0],externalPicks[Math.floor(externalPicks.length/2)],externalPicks[externalPicks.length-1]]
          .filter(Boolean);
        const externalChecks=await Promise.all(selected.map(async p=>{
          try{
            const r=await fetch(p.images[0],{signal:AbortSignal.timeout(11000),redirect:'follow'});
            const bytes=(await r.arrayBuffer()).byteLength;
            return {id:p.id,http:r.status,type:r.headers.get('content-type'),bytes};
          }catch(e){return {id:p.id,error:String(e.message).slice(0,100)}}
        }));
        const p=picks[0];
        let detail;
        try{
          const r=await fetch(origin+'/api/products/'+encodeURIComponent(p.slug),{
            signal:AbortSignal.timeout(11000)});
          const d=await r.json();
          detail={http:r.status,nameMatches:d.product?.name===p.name,relatedCount:d.related?.length,
            reviewsCount:d.reviews?.length};
        }catch(e){detail={error:String(e.message).slice(0,100)}}
        const anonymousChecks=await Promise.all(['/api/auth/me','/api/admin/orders'].map(async p=>{
          const r=await fetch(origin+p,{signal:AbortSignal.timeout(11000)});
          return {path:p,http:r.status,cacheControl:r.headers.get('cache-control')};
        }));
        const cfg=await fetchPublic('/api/config');
        const seller=cfg.seller||{};
        const legal={name:!!String(seller.name||'').trim(),innDigits:String(seller.inn||'').replace(/\D/g,'').length,ogrnDigits:String(seller.ogrn||'').replace(/\D/g,'').length,address:!!String(seller.address||'').trim(),contact:!!String(seller.contact||'').trim(),contactHasPhone:/\d[\d ()+-]{8,}\d/.test(String(seller.contact||''))};
        const missing={description:items.filter(p=>!String(p.description||'').trim()).length,composition:items.filter(p=>!String(p.composition||'').trim()).length,material:items.filter(p=>!String(p.material||'').trim()).length,width:items.filter(p=>!String(p.width||'').trim()).length};
        const html=await (await fetch(origin+'/',{signal:AbortSignal.timeout(10000)})).text();
        const js=await (await fetch(origin+'/js/app.js',{signal:AbortSignal.timeout(10000)})).text();
        const routes=[...new Set([...html.matchAll(/href="#([^"]+)"/g)].map(m=>m[1]))];
        const staticChecks=await Promise.all([...new Set([...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(m=>m[1]))].map(async p=>{try{const r=await fetch(origin+p,{signal:AbortSignal.timeout(10000)});return {p,status:r.status}}catch{return {p,status:'error'}}}));
        const pagesAudit={routes,staticChecks,delivery:js.includes('function renderDeliveryPayment'),returns:js.includes('function renderReturns'),privacy:js.includes('function renderPrivacy'),sellerFooter:js.includes('legalFooter.textContent'),payDisabled:js.includes('disabled>Оплатить</button>')};
        const facets=await fetchPublic('/api/products/facets');
        const materials=facets.materials||[];
        return {pageTotals:pages.map(x=>({total:x.total,page:x.page,itemCount:x.items?.length})),
          countedItems:items.length,duplicateNameIds:nameDuplicates,invalidItems:bad.slice(0,15).map(p=>p.id),imageHosts,
          imageChecks,externalChecks,detail,anonymousChecks,
          legal,missing,pagesAudit,
          materialCount:materials.length,viscose:materials.filter(m=>/вискоз/i.test(String(m)))};
      }catch(e){return {error:String(e.message).slice(0,160)}}
    };
    const deepResult=await deep();
    res.json({checks:result,deep:deepResult});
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
