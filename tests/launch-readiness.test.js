'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
const html=fs.readFileSync(path.join(root,'public/index.html'),'utf8');
const script=fs.readFileSync(path.join(root,'public/js/app.js'),'utf8');
const css=fs.readFileSync(path.join(root,'public/css/v2.css'),'utf8');
const shopApi=fs.readFileSync(path.join(root,'shop-api.js'),'utf8');
const auth=fs.readFileSync(path.join(root,'shop-auth.js'),'utf8');
const orders=fs.readFileSync(path.join(root,'shop-orders.js'),'utf8');

test('Store references its real domain and no fake analytics',()=>{
  assert.match(html,/<link rel="canonical" href="https:\/\/matreshka-chita\.ru\/">/);
  assert.match(html,/<meta property="og:url" content="https:\/\/matreshka-chita\.ru\/">/);
  assert.doesNotMatch(html,/matreshka-v2\.vercel\.app/);
  assert.doesNotMatch(html,/демо-счётчик|ym\(00000000/);
});

test('Storefront uses the same theme when ordering is activated',()=>{
  assert.match(html,/<body class="shop-theme">/);
  assert.match(css,/\.shop-theme \.header/);
  assert.doesNotMatch(script,/classList\.toggle\('v2-preview'/);
  assert.doesNotThrow(()=>new Function(script));
});

test('No dead blog links or fabricated wholesale offers remain',()=>{
  assert.match(script,/Советы по выбору ткани/);
  assert.doesNotMatch(script,/Полная статья скоро появится|Отсрочку платежа|Специальные оптовые цены от 10 000/);
  assert.match(script,/name="consent" required/);
  assert.match(orders,/type==='b2b' && b\.consent!==true/);
});

test('Contact, checkout and product buttons have truthful alternatives',()=>{
  assert.match(script,/function renderDeliveryPayment\(/);
  assert.match(html,/#\/delivery/);
  assert.match(script,/Заказать по телефону/);
  assert.match(script,/if\(Shop\.acceptingOrders\)\{addToCart\(p\);navigate\('#\/checkout'\);\} else/);
  assert.doesNotMatch(script,/Оформление онлайн-заказов пока недоступно|Оформление заказов пока не включено/);
});

test('Real payment and orders remain disabled until explicit activation',()=>{
  assert.match(shopApi,/process\.env\.SHOP_OPEN==='1'/);
  assert.match(shopApi,/paymentsOnline:false/);
  assert.match(shopApi,/app\.post\('\/api\/orders'/);
  assert.match(auth,/secureSessionCookies/);
  assert.match(shopApi,/Cache-Control','no-store'/);
});

test('Merchant legal details are visible only when configured',()=>{
  assert.match(html,/id="sellerLegal" hidden/);
  assert.match(script,/legalFooter\.hidden=!Shop\.seller/);
  assert.match(script,/ОГРН\/ОГРНИП/);
});
