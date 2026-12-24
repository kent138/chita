'use strict';

const crypto=require('node:crypto');
const {createGateway}=require('./shop-alfa-gateway');
const METHOD='Онлайн';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fail=(message,statusCode=400)=>Object.assign(new Error(message),{statusCode});
const gateway=createGateway();
// The merchant must independently confirm its fiscal receipt process before
// accepting Internet payments. This flag does NOT implement fiscalization.
const enabled=()=>gateway.enabled&&gateway.canLookupByNumber&&process.env.ALFA_FISCALIZATION_CONFIRMED==='1';
const toKopeks=total=>Math.round(Number(total)*100);
const requestHash=b=>crypto.createHash('sha256').update(JSON.stringify([
 b.customerName,b.customerPhone,b.deliveryMethod,b.deliveryAddress,b.paymentMethod,
 b.comment,[...b.quantities].sort((a,b)=>a[0]-b[0])
])).digest('hex');
const merchantNumber=id=>'mtr-'+String(id);
const bankInput=row=>({orderNumber:merchantNumber(row.order_id),amount:toKopeks(row.total_price),returnRef:row.public_ref});
function transition(result,order){
 if(result.paid&&order.payment_status==='Ожидает оплаты'&&order.status!=='Отменён')
   return 'paid';
 if(result.cancelled&&order.payment_status==='Ожидает оплаты'&&order.status!=='Отменён')
   return 'cancelled';
 if(result.refunded&&order.payment_status!=='Возврат')return 'refunded';
 return null;
}
function createPayments(pool,bank=gateway){
 const selection='SELECT a.*,o.total_price,o.status,o.payment_status FROM shop_alfa_payments a JOIN shop_orders o ON o.id=a.order_id';
 async function reserve(c,orderId,input){
   const ref=crypto.randomUUID();
   await c.query('INSERT INTO shop_alfa_payments(order_id,public_ref,request_hash) VALUES($1,$2,$3)',[orderId,ref,requestHash(input)]);
   return ref;
 }
 async function findOrder(id){
   return (await pool.query(selection+' WHERE a.order_id=$1',[id])).rows[0];
 }
 function reply(row){
   if(!row)throw fail('Платёж не найден',404);
   const out={ok:true,orderId:Number(row.order_id),total:Number(row.total_price),paymentStatus:row.payment_status,paymentRef:row.public_ref};
   if(row.payment_status==='Ожидает оплаты'&&row.status!=='Отменён'&&row.registration_state==='registered'&&row.payment_url)
     out.paymentUrl=row.payment_url;
   if(!out.paymentUrl&&row.payment_status==='Ожидает оплаты')
     out.message='Заказ сохранён. Проверяем возможность оплаты. Не создавайте повторный заказ.';
   return out;
 }
 async function start(id,input){
   const row=await findOrder(id);
   if(!row||row.request_hash!==requestHash(input))throw fail('Заказ уже создан с другими данными',409);
   // Claim once, before external side effects. After a timeout do not blindly
   // register a second payment. Background reconciliation uses orderNumber.
   const claim=await pool.query("UPDATE shop_alfa_payments SET registration_state='registering' WHERE order_id=$1 AND registration_state='new' RETURNING order_id",[id]);
   if(claim.rowCount){
     try{
       const result=await bank.register(bankInput(row));
       await pool.query("UPDATE shop_alfa_payments SET registration_state='registered',bank_order_id=$2,payment_url=$3 WHERE order_id=$1",[id,result.bankOrderId,result.paymentUrl]);
     }catch{
       await pool.query("UPDATE shop_alfa_payments SET registration_state='review' WHERE order_id=$1 AND registration_state='registering'",[id]);
     }
   }
   return reply(await findOrder(id));
 }
 async function reconcile(id){
   // Persist throttle across instances so opening a return page repeatedly
   // does not produce repeated bank calls.
   const claim=await pool.query("UPDATE shop_alfa_payments SET last_checked_at=now() WHERE order_id=$1 AND registration_state IN ('registering','registered','review') AND (last_checked_at IS NULL OR last_checked_at<now()-interval '20 seconds') RETURNING order_id",[id]);
   if(!claim.rowCount)return;
   const row=await findOrder(id);
   if(!row||!bank.configured)return;
   let result;
   try{result=await bank.status(row.bank_order_id||null,bankInput(row));}
   catch{return;}
   if(!result.paid&&!result.cancelled&&!result.refunded)return;
   const c=await pool.connect();
   try{
     await c.query('BEGIN');
     const locked=(await c.query('SELECT status,payment_status FROM shop_orders WHERE id=$1 FOR UPDATE',[id])).rows[0];
     if(locked){
       switch(transition(result,locked)){
         case 'paid':
           await c.query("UPDATE shop_orders SET payment_status='Оплачен',updated_at=now() WHERE id=$1",[id]);break;
         case 'cancelled':
           await c.query('UPDATE shop_products p SET stock=p.stock+i.qty,updated_at=now() FROM (SELECT product_id,sum(quantity)::int AS qty FROM shop_order_items WHERE order_id=$1 AND product_id IS NOT NULL GROUP BY product_id) i WHERE p.id=i.product_id',[id]);
           await c.query("UPDATE shop_orders SET status='Отменён',updated_at=now() WHERE id=$1",[id]);break;
         case 'refunded':
           await c.query("UPDATE shop_orders SET payment_status='Возврат',updated_at=now() WHERE id=$1",[id]);break;
       }
     }
     await c.query('COMMIT');
   }catch(e){try{await c.query('ROLLBACK');}catch{}throw e;}
   finally{c.release();}
 }
 async function byRef(ref){
   if(typeof ref!=='string'||!UUID.test(ref))throw fail('Платёж не найден',404);
   let row=(await pool.query(selection+' WHERE a.public_ref=$1',[ref])).rows[0];
   if(!row)throw fail('Платёж не найден',404);
   if(bank.configured)await reconcile(row.order_id);
   row=await findOrder(row.order_id);
   // The opaque reference exposes no buyer data or internal credentials.
   const {orderId,total,paymentStatus,paymentUrl,message}=reply(row);
   return {orderId,total,paymentStatus,paymentUrl,message,cancelled:row.status==='Отменён'};
 }
 async function batch(){
   if(!bank.configured)return;
   const r=await pool.query("SELECT a.order_id FROM shop_alfa_payments a JOIN shop_orders o ON o.id=a.order_id WHERE a.registration_state IN ('registering','registered','review') AND o.status<>'Отменён' AND o.payment_status<>'Возврат' AND (a.last_checked_at IS NULL OR a.last_checked_at<now()-CASE WHEN o.payment_status='Оплачен' THEN interval '15 minutes' ELSE interval '1 minute' END) ORDER BY a.last_checked_at NULLS FIRST LIMIT 10");
   await Promise.allSettled(r.rows.map(x=>reconcile(x.order_id)));
 }
 return {reserve,start,byRef,batch};
}
module.exports={METHOD,enabled,createPayments,toKopeks,transition,requestHash};
