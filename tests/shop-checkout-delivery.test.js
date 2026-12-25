'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const src=fs.readFileSync(path.join(__dirname,'../shop-orders.js'),'utf8');
const sandbox={module:{exports:{}},require:(name)=>{
 if(name==='./shop-db')return {pool:{}};
 if(name==='./shop-alfa-orders')return {METHOD:'Онлайн',createPayments:()=>({})};
 if(name==='./shop-auth')return {
  safeText:(x,max)=>String(x||'').trim().slice(0,max),
  normPhone:x=>String(x).replace(/\D/g,''),
  error:(msg)=>new Error(msg)
 };
 return require(name);
}};
vm.runInNewContext(src,sandbox);
const {checkoutInput}=sandbox.module.exports;
const order={customerName:'Покупатель',customerPhone:'79000000000',deliveryMethod:'СДЭК',
 paymentMethod:'Онлайн',items:[{id:1,quantity:1}],consent:true};
test('shipping requires separate city and pickup address',()=>{
 assert.throws(()=>checkoutInput({...order,deliveryAddress:'ул. Ленина, 10'}),/город/);
 assert.throws(()=>checkoutInput({...order,deliveryCity:'Чита'}),/адрес/);
 assert.throws(()=>checkoutInput({...order,deliveryCity:{},deliveryAddress:'ул. Ленина, 10'}),/город/);
 assert.throws(()=>checkoutInput({...order,deliveryCity:'Чита',deliveryAddress:'x'.repeat(401)}),/адрес/);
});
test('both carriers save a normalized city and address for the seller',()=>{
 for(const method of ['Почта России','СДЭК']){
  const b=checkoutInput({...order,deliveryMethod:method,deliveryCity:'  Иркутск  ',deliveryAddress:'ул. Ленина,   10'});
  assert.equal(b.deliveryMethod,method);
  assert.equal(b.deliveryAddress,'Город: Иркутск; Адрес: ул. Ленина, 10');
 }
});
test('pickup discards any previously entered shipping address',()=>{
 const b=checkoutInput({...order,deliveryMethod:'Самовывоз',deliveryCity:'Иркутск',deliveryAddress:'ул. Ленина, 10'});
 assert.equal(b.deliveryMethod,'Самовывоз');
 assert.equal(b.deliveryAddress,'');
});
test('unknown delivery method is rejected',()=>{
 assert.throws(()=>checkoutInput({...order,deliveryMethod:'Другой'}),/доставку/);
});
