/* ============================================================
   Мануфактура «Матрёшка» — клиентская логика (SPA)
   Роутер, каталог, корзина, авторизация, админ-панели.
   ============================================================ */

'use strict';

// -------------------- Состояние приложения --------------------
function storedJSON(key,fallback){
  try {
    const raw=JSON.parse(localStorage.getItem(key)||'null');
    return raw===null?fallback:raw;
  } catch { return fallback; }
}
// Device-local accounts never issue server tokens or send passwords online.
const currentLocalUser=window.LocalAccounts?.current()||null;
const currentLocalKeys=currentLocalUser?window.LocalAccounts.keys(currentLocalUser):null;
const storedCart=storedJSON(currentLocalKeys?.cart||'mtr_cart',[]);
const storedLikes=storedJSON(currentLocalKeys?.favorites||'mtr_fav',[]);
const State = {
  token: localStorage.getItem('mtr_token') || null,
  user: storedJSON('mtr_user',null),
  cloudSession:sessionStorage.getItem('mtr_cloud_api_session')||null,
  localUser:currentLocalUser,
  cart: Array.isArray(storedCart)?storedCart.filter(i=>i&&Number.isSafeInteger(i.id)&&i.id>0&&Number.isFinite(Number(i.price))&&Number(i.price)>=0&&Number.isSafeInteger(i.quantity)&&i.quantity>0).slice(0,150):[],
  favorites: Array.isArray(storedLikes)?[...new Set(storedLikes.map(Number).filter(id=>Number.isSafeInteger(id)&&id>0))].slice(0,1000):[],
  adminPassword: null,          // старое значение больше не используется: вход через защищённую cookie
  adminLockTimer: null,
  moderationTimer: null         // таймер polling для панели модерации
};

const Shop = { databaseReady:false, acceptingOrders:false, paymentsOnline:false, adminConfigured:false, customerAccountsEnabled:false, cloudAccountsEnabled:false, cloudAccountApiBase:'', seller:null };
const CatalogCache=new Map();

// -------------------- API-обёртка --------------------
async function api(path, { method = 'GET', body, admin = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  // Russian free-tier PHP identity endpoints are called DIRECTLY from the
  // shopper's browser. No name, password or bearer token passes via Vercel.
  const external=path.startsWith('/cloud-auth/')&&!!Shop.cloudAccountApiBase;
  const action=external?path.slice('/cloud-auth/'.length):'';
  if(external&&!['register','login','logout','me','favorites','cart'].includes(action))
    throw new Error('Неверный запрос аккаунта');
  const url=external
    ?Shop.cloudAccountApiBase+(Shop.cloudAccountApiBase.includes('?')?'&':'?')+'action='+encodeURIComponent(action)
    :'/api'+path;
  if(external&&State.cloudSession)headers.Authorization='Bearer '+State.cloudSession;
  let res;
  try {
    res = await fetch(url, {
      method,headers,credentials:external?'omit':'same-origin',
      body:body?JSON.stringify(body):undefined
    });
  } catch (e) {
    // Browser may report a blocked oversized upload as a network error;
    // avoid blaming the shopper's Internet connection.
    if(path.startsWith('/admin/products'))
      throw new Error('Не удалось передать товар на сервер DADA Cloud. Проверьте соединение и попробуйте сохранить ещё раз; если ошибка повторится, сообщите нам.');
    throw new Error('Нет связи с магазином. Проверьте интернет и повторите попытку.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const failure = new Error(data.error || ('Ошибка сервера (код ' + res.status + ')'));
    failure.retryAfterSeconds=Number(data.retryAfterSeconds)||0;
    failure.status=res.status;
    throw failure;
  }
  return data;
}

// -------------------- Утилиты --------------------
const $ = (sel, ctx = document) => ctx.querySelector(sel);
const $$ = (sel, ctx = document) => [...ctx.querySelectorAll(sel)];
const money = n => new Intl.NumberFormat('ru-RU').format(Math.round(n)) + ' ₽';
// Текущий каталог тканей продаётся на метраж. Для фурнитуры без указанной единицы не предполагаем способ продажи.
const productUnit = p => typeof p?.unit === 'string' && ['м','шт.',''].includes(p.unit) ? p.unit : /фурнитур/i.test(String(p?.category||'')) ? '' : 'м';
const unitPrice = p => money(p.price) + (productUnit(p) ? ' / ' + productUnit(p) : '');
const itemQuantity = (p, value) => String(value) + (productUnit(p) ? ' ' + productUnit(p) : '');
const formatShopDate = d => { const s=String(d||''); const x=new Date(s); return Number.isNaN(x.getTime()) ? s : x.toLocaleString('ru-RU'); };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' toast--' + type : '');
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 2600);
  setTimeout(() => el.remove(), 3000);
}

function localStorageKeys(){
  if(Shop.cloudAccountsEnabled&&State.token==='cloud'&&State.user?.id){
    const id=String(State.user.id);
    if(/^[a-f0-9-]{36}$/i.test(id))
      return {cart:'mtr_cloud_cart_'+id,favorites:'mtr_cloud_fav_'+id};
  }
  if(Shop.customerAccountsEnabled&&State.token==='session'&&Number.isSafeInteger(Number(State.user?.id))&&Number(State.user?.id)>0){
    const id=String(State.user.id);
    return {cart:'mtr_account_cart_'+id,favorites:'mtr_account_fav_'+id};
  }
  return State.localUser&&window.LocalAccounts
    ?window.LocalAccounts.keys(State.localUser)
    :{cart:'mtr_cart',favorites:'mtr_fav'};
}
let cartUpload=Promise.resolve(),likesUpload=Promise.resolve();
function saveCart() {
  localStorage.setItem(localStorageKeys().cart,JSON.stringify(State.cart));
  updateCartBadge();
  if(Shop.cloudAccountsEnabled&&State.token==='cloud'){
    const cart=State.cart.map(i=>({id:Number(i.id),quantity:Number(i.quantity)}));
    cartUpload=cartUpload.catch(()=>{}).then(()=>
      api('/cloud-auth/cart',{method:'PUT',body:{cart}})
    );
    cartUpload.catch(()=>toast('Корзина сохранена на устройстве, но синхронизация пока недоступна','error'));
  }else if(Shop.customerAccountsEnabled&&State.token==='session'){
    const cart=State.cart.map(i=>({id:Number(i.id),quantity:Number(i.quantity)}));
    cartUpload=cartUpload.catch(()=>{}).then(()=>
      api('/auth/cart',{method:'PUT',body:{cart}})
    );
    cartUpload.catch(()=>toast('Не удалось сохранить корзину на сервере','error'));
  }
}
function saveFav() {
  localStorage.setItem(localStorageKeys().favorites,JSON.stringify(State.favorites));
  updateFavBadge();
  if(Shop.cloudAccountsEnabled&&State.token==='cloud'){
    const favorites=[...State.favorites];
    likesUpload=likesUpload.catch(()=>{}).then(()=>
      api('/cloud-auth/favorites',{method:'PUT',body:{favorites}})
    );
    likesUpload.catch(()=>toast('Избранное сохранено на устройстве, но синхронизация пока недоступна','error'));
  }else if(State.token&&Shop.customerAccountsEnabled)
    api('/auth/favorites',{method:'PUT',body:{favorites:State.favorites}})
      .catch(()=>toast('Не удалось синхронизировать избранное','error'));
}
function updateCartBadge() {
  const count = State.cart.reduce((s, i) => s + i.quantity, 0);
  const b = $('#cartBadge'); b.textContent = count; b.hidden = count === 0;
}
function updateFavBadge() {
  const b = $('#favBadge'); b.textContent = State.favorites.length; b.hidden = State.favorites.length === 0;
}

// ============================================================
//  МОДАЛЬНОЕ ОКНО (универсальное)
// ============================================================
function openModal(html, wide = '') {
  const modal = $('#modal');
  modal.className = 'modal' + (wide ? ' modal--' + wide : '');
  $('#modalContent').innerHTML = html;
  $('#modalOverlay').hidden = false;
  document.body.style.overflow = 'hidden';
}
function closeModal() {
  $('#modalOverlay').hidden = true;
  document.body.style.overflow = '';
  if (State.adminLockTimer) { clearInterval(State.adminLockTimer); State.adminLockTimer = null; }
  if (State.moderationTimer) { clearInterval(State.moderationTimer); State.moderationTimer = null; }
}
$('#modalClose').addEventListener('click', closeModal);
$('#modalOverlay').addEventListener('click', e => { if (e.target.id === 'modalOverlay') closeModal(); });

// ============================================================
//  АВТОРИЗАЦИЯ
// ============================================================
function authModal(tab = 'login') {
  if(Shop.cloudAccountsEnabled){
    openModal(`
      <div class="modal__tabs">
        <button data-tab="login" class="${tab==='login'?'active':''}">Вход</button>
        <button data-tab="register" class="${tab==='register'?'active':''}">Регистрация</button>
      </div>
      <div id="authFormWrap"></div>
      <p class="local-auth-note">Аккаунт работает на разных устройствах. Для входа нужны только логин и пароль. Не используйте в качестве логина телефон, ФИО или электронную почту.</p>`);
    $$('.modal__tabs button').forEach(b=>
      b.addEventListener('click',()=>renderCloudAuthForm(b.dataset.tab)));
    renderCloudAuthForm(tab);
    return;
  }
  if(!Shop.customerAccountsEnabled){
    openModal(`
      <div class="local-profile-intro">
        <div class="local-profile-intro__icon">♥</div>
        <h2>Вход в личный кабинет</h2>
        <p>Не удалось связаться с сервисом аккаунтов. Обновите страницу и попробуйте ещё раз.</p>
        <p>Вы можете пользоваться каталогом, корзиной и избранным на этом устройстве.</p>
        <div class="local-profile-intro__actions">
          <button class="btn btn--primary" id="openGuestProfile">Мои лайки</button>
          <button class="btn btn--ghost" id="openGuestCart">Моя корзина</button>
        </div>
      </div>`);
    $('#openGuestProfile').addEventListener('click',()=>{closeModal();navigate('#/account?tab=fav');});
    $('#openGuestCart').addEventListener('click',()=>{closeModal();openCart();});
    return;
  }
  openModal(`
    <div class="modal__tabs">
      <button data-tab="login" class="${tab==='login'?'active':''}">Вход</button>
      <button data-tab="register" class="${tab==='register'?'active':''}">Регистрация</button>
    </div>
    <div id="authFormWrap"></div>
  `);
  $$('.modal__tabs button').forEach(b =>
    b.addEventListener('click', () => renderAuthForm(b.dataset.tab)));
  renderAuthForm(tab);
}

// Local accounts: credentials are never sent to a server.
function renderCloudAuthForm(tab){
  $$('.modal__tabs button').forEach(b=>b.classList.toggle('active',b.dataset.tab===tab));
  const wrap=$('#authFormWrap');
  const isRegister=tab==='register';
  wrap.innerHTML=`
    <h2>${isRegister?'Создать аккаунт':'С возвращением!'}</h2>
    <p class="local-auth-subtitle">${isRegister?'Аккаунт сохранит корзину и лайки на всех ваших устройствах.':'Войдите, чтобы увидеть сохранённые товары и избранное.'}</p>
    <div class="form-error" id="authErr" hidden></div>
    <form id="cloudAuthForm">
      <div class="form-row"><label>Логин</label><input name="username" minlength="3" maxlength="32" autocomplete="username" autocapitalize="off" placeholder="Например, fabriclover23" required></div>
      <div class="form-row"><label>Пароль</label><input name="password" type="password" minlength="${isRegister?10:1}" maxlength="128" autocomplete="${isRegister?'new-password':'current-password'}" required></div>
      ${isRegister?'<div class="form-row"><label>Повторите пароль</label><input name="passwordRepeat" type="password" minlength="10" maxlength="128" autocomplete="new-password" required></div><label class="checkbox-row consent-row"><input name="consent" type="checkbox" required><span>Принимаю <a href="#/privacy" data-link onclick="closeModal()">условия обработки данных аккаунта</a></span></label>':''}
      <button class="btn btn--primary btn--block btn--lg" type="submit">${isRegister?'Зарегистрироваться':'Войти'}</button>
    </form>`;
  $('#cloudAuthForm').addEventListener('submit',async e=>{
    e.preventDefault();
    const button=e.target.querySelector('[type="submit"]');
    const f=new FormData(e.target);
    if(isRegister&&f.get('password')!==f.get('passwordRepeat'))
      return showAuthErr('Пароли не совпадают');
    button.disabled=true;
    try{
      const body={username:f.get('username'),password:f.get('password')};
      if(isRegister){body.passwordRepeat=f.get('passwordRepeat');body.consent=f.get('consent')==='on';}
      const data=await api('/cloud-auth/'+(isRegister?'register':'login'),{method:'POST',body});
      await activateCloudProfile(data.user,true,data.token);
      closeModal();
      renderAuthUI();
      toast('Добро пожаловать! Корзина и избранное синхронизированы.','success');
      navigate('#/account?tab=fav');router();
    }catch(err){showAuthErr(err.message);}
    finally{button.disabled=false;}
  });
}
// Get current product descriptions from the merchandise catalogue. Account
// storage contains only product IDs and quantities; prices are NEVER trusted.
async function productsForCloudCart(remote){
  const needed=new Set(remote.map(i=>i.id));
  const found=new Map();
  if(!needed.size)return found;
  for(let page=1;page<=50&&needed.size;page++){
    const result=await api('/products?limit=48&page='+page);
    for(const p of result.items||[])if(needed.has(Number(p.id))){
      found.set(Number(p.id),p);
      needed.delete(Number(p.id));
    }
    if(page>=(result.pages||1))break;
  }
  return found;
}
async function activateCloudProfile(user,mergeGuest,sessionToken){
  const guestCart=mergeGuest?State.cart:[],guestLikes=mergeGuest?State.favorites:[];
  const remoteLikes=Array.isArray(user.favorites)?user.favorites.map(Number):[];
  const remoteCart=Array.isArray(user.cart)?user.cart:[];
  const quantities=new Map();
  for(const i of remoteCart){
    const id=Number(i.id),qty=Number(i.quantity);
    if(Number.isSafeInteger(id)&&id>0&&Number.isSafeInteger(qty)&&qty>0)
      quantities.set(id,Math.min(qty,100));
  }
  for(const i of guestCart){
    const id=Number(i.id),qty=Number(i.quantity);
    if(Number.isSafeInteger(id)&&id>0&&Number.isSafeInteger(qty)&&qty>0)
      quantities.set(id,Math.min(100,(quantities.get(id)||0)+qty));
  }
  const productMap=await productsForCloudCart([...quantities].map(([id,quantity])=>({id,quantity})));
  State.cart=[...quantities].flatMap(([id,quantity])=>{
    const p=productMap.get(id);
    if(!p||Number(p.stock)<=0)return [];
    return [{id,name:p.name,price:Number(p.price),image:p.images?.[0]||'',
      stock:p.stock,unit:productUnit(p),quantity:Math.min(quantity,Number(p.stock))}];
  });
  State.favorites=[...new Set([...remoteLikes,...guestLikes.map(Number)])]
    .filter(id=>Number.isSafeInteger(id)&&id>0).slice(0,1000);
  State.localUser=null;
  State.token='cloud';State.user=user;
  if(Shop.cloudAccountApiBase&&sessionToken){
    State.cloudSession=sessionToken;
    sessionStorage.setItem('mtr_cloud_api_session',sessionToken);
  }
  localStorage.setItem('mtr_token','cloud');
  localStorage.setItem('mtr_user',JSON.stringify(user));
  if(mergeGuest){
    localStorage.removeItem('mtr_cart');
    localStorage.removeItem('mtr_fav');
  }
  saveCart();saveFav();updateCartBadge();updateFavBadge();
}

// Native accounts live on the same Russian PostgreSQL server as inventory and
// orders. Only IDs and quantities are persisted; prices are refreshed from the
// trusted catalogue before displaying saved items on another device.
async function restoreNativeCart(remote,guest){
  const quantities=new Map();
  for(const item of [...remote,...guest]){
    const id=Number(item?.id),qty=Number(item?.quantity);
    if(Number.isSafeInteger(id)&&id>0&&Number.isSafeInteger(qty)&&qty>0){
      const previous=quantities.get(id)||0;
      quantities.set(id,Math.min(100,previous+qty));
    }
  }
  const productMap=await productsForCloudCart([...quantities].map(([id,quantity])=>({id,quantity})));
  return [...quantities].flatMap(([id,quantity])=>{
    const p=productMap.get(id);
    if(!p||Number(p.stock)<=0)return [];
    return [{id,name:p.name,price:Number(p.price),image:p.images?.[0]||'',
      stock:p.stock,unit:productUnit(p),quantity:Math.min(quantity,Number(p.stock))}];
  });
}
async function activateNativeProfile(user,mergeGuest){
  const guestCart=mergeGuest?State.cart:[],guestLikes=mergeGuest?State.favorites:[];
  const remoteCart=Array.isArray(user.cart)?user.cart:[];
  const cart=await restoreNativeCart(remoteCart,guestCart);
  const remoteLikes=Array.isArray(user.favorites)?user.favorites.map(Number):[];
  const favorites=[...new Set([...remoteLikes,...guestLikes.map(Number)])]
    .filter(id=>Number.isSafeInteger(id)&&id>0).slice(0,1000);
  State.token='session';State.user=user;State.localUser=null;
  State.cart=cart;State.favorites=favorites;
  localStorage.setItem('mtr_token','session');
  localStorage.setItem('mtr_user',JSON.stringify(user));
  if(mergeGuest){
    localStorage.removeItem('mtr_cart');
    localStorage.removeItem('mtr_fav');
  }
  saveCart();saveFav();updateCartBadge();updateFavBadge();
}

function renderLocalAuthForm(tab){
  $$('.modal__tabs button').forEach(b=>b.classList.toggle('active',b.dataset.tab===tab));
  const wrap=$('#authFormWrap');
  if(tab==='register'){
    wrap.innerHTML=`
      <h2>Создать профиль</h2>
      <p class="local-auth-subtitle">Корзина и лайки будут сохранены в вашем профиле на этом устройстве.</p>
      <div class="form-error" id="authErr" hidden></div>
      <form id="localRegisterForm">
        <div class="form-row"><label>Имя</label><input name="name" minlength="2" maxlength="48" autocomplete="nickname" placeholder="Как к вам обращаться?" required></div>
        <div class="form-row"><label>Логин</label><input name="username" minlength="3" maxlength="32" autocapitalize="off" autocomplete="username" placeholder="Придумайте логин" required></div>
        <div class="form-row"><label>Пароль (минимум 10 символов)</label><input name="password" type="password" minlength="10" maxlength="128" autocomplete="new-password" required></div>
        <div class="form-row"><label>Повторите пароль</label><input name="passwordRepeat" type="password" minlength="10" autocomplete="new-password" required></div>
        <button class="btn btn--primary btn--block btn--lg" type="submit">Зарегистрироваться</button>
      </form>`;
    $('#localRegisterForm').addEventListener('submit',async e=>{
      e.preventDefault();
      const submit=e.target.querySelector('button[type="submit"]');
      submit.disabled=true;
      const f=new FormData(e.target);
      try{
        const user=await window.LocalAccounts.register({
          name:f.get('name'),username:f.get('username'),
          password:f.get('password'),passwordRepeat:f.get('passwordRepeat')
        });
        activateLocalProfile(user,true);
      }catch(err){showAuthErr(err.message);}
      finally{submit.disabled=false;}
    });
  }else{
    wrap.innerHTML=`
      <h2>Войти в профиль</h2>
      <p class="local-auth-subtitle">Введите логин и пароль профиля, созданного в этом браузере.</p>
      <div class="form-error" id="authErr" hidden></div>
      <form id="localLoginForm">
        <div class="form-row"><label>Логин</label><input name="username" autocomplete="username" required></div>
        <div class="form-row"><label>Пароль</label><input name="password" type="password" autocomplete="current-password" required></div>
        <button class="btn btn--primary btn--block btn--lg" type="submit">Войти</button>
      </form>`;
    $('#localLoginForm').addEventListener('submit',async e=>{
      e.preventDefault();
      const submit=e.target.querySelector('button[type="submit"]');
      submit.disabled=true;
      const f=new FormData(e.target);
      try{
        const user=await window.LocalAccounts.login({
          username:f.get('username'),password:f.get('password')
        });
        activateLocalProfile(user,false);
      }catch(err){showAuthErr(err.message);}
      finally{submit.disabled=false;}
    });
  }
}
function activateLocalProfile(user,adoptGuest){
  const previousCart=State.cart,previousLikes=State.favorites;
  State.localUser=user;
  const keys=localStorageKeys();
  let cart=storedJSON(keys.cart,[]),likes=storedJSON(keys.favorites,[]);
  cart=Array.isArray(cart)?cart:[];
  likes=Array.isArray(likes)?likes:[];
  if(adoptGuest){
    const byId=new Map(cart.map(item=>[item.id,item]));
    for(const item of previousCart){
      const existing=byId.get(item.id);
      if(existing){
        existing.quantity=Math.min(Math.max(0,Number(existing.stock)||Number(item.stock)||999),
          Number(existing.quantity)+Number(item.quantity));
      }else byId.set(item.id,item);
    }
    cart=[...byId.values()];
    likes=[...new Set([...likes,...previousLikes])];
    localStorage.removeItem('mtr_cart');
    localStorage.removeItem('mtr_fav');
  }
  State.cart=cart.filter(i=>i&&Number.isSafeInteger(i.id)&&Number.isSafeInteger(i.quantity)&&i.quantity>0).slice(0,150);
  State.favorites=[...new Set(likes.map(Number).filter(id=>Number.isSafeInteger(id)&&id>0))].slice(0,1000);
  saveCart();saveFav();
  closeModal();renderAuthUI();
  toast('Добро пожаловать, '+user.name+'!','success');
  navigate('#/account?tab=fav');
  router();
}
function exitLocalProfile(){
  window.LocalAccounts.logout();
  State.localUser=null;
  const guestCart=storedJSON('mtr_cart',[]),guestLikes=storedJSON('mtr_fav',[]);
  State.cart=Array.isArray(guestCart)?guestCart:[];
  State.favorites=Array.isArray(guestLikes)?guestLikes:[];
  updateCartBadge();updateFavBadge();
}

function renderAuthForm(tab) {
  $$('.modal__tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  const wrap = $('#authFormWrap');
  if (tab === 'login') {
    wrap.innerHTML = `
      <h2>С возвращением!</h2>
      <p style="color:var(--ink-soft);margin-bottom:20px">Войдите, чтобы видеть заказы и избранное.</p>
      <div class="form-error" id="authErr" hidden></div>
      <form id="loginForm">
        <div class="form-row"><label>Телефон</label><input name="phone" type="tel" placeholder="+7 914 000-00-00" required></div>
        <div class="form-row"><label>Пароль</label><input name="password" type="password" required></div>
        <button class="btn btn--primary btn--block btn--lg" type="submit">Войти</button>
      </form>`;
    $('#loginForm').addEventListener('submit', handleLogin);
  } else {
    wrap.innerHTML = `
      <h2>Создать аккаунт</h2>
      <p style="color:var(--ink-soft);margin-bottom:20px">Быстрая регистрация — только нужное.</p>
      <div class="form-error" id="authErr" hidden></div>
      <form id="registerForm">
        <div class="form-row"><label>Имя</label><input name="name" placeholder="Как вас зовут?" required></div>
        <div class="form-row"><label>Телефон</label><input name="phone" type="tel" placeholder="+7 914 000-00-00" required></div>
        <div class="form-row"><label>Пароль</label><input name="password" type="password" placeholder="Не короче 10 символов" required></div>
        <div class="form-row"><label>Повторите пароль</label><input name="passwordRepeat" type="password" required></div>
        <label class="checkbox-row consent-row">
          <input type="checkbox" name="consent" id="regConsent" required>
          <span>Я согласен(а) на <a href="#/privacy" data-link onclick="closeModal()">обработку персональных данных</a></span>
        </label>
        <button class="btn btn--primary btn--block btn--lg" type="submit">Зарегистрироваться</button>
      </form>`;
    $('#registerForm').addEventListener('submit', handleRegister);
  }
}

function showAuthErr(msg) { const e = $('#authErr'); if (e) { e.textContent = msg; e.hidden = false; } }

async function handleLogin(e) {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const data = await api('/auth/login', { method: 'POST',
      body: { phone: f.get('phone'), password: f.get('password') } });
    await onAuthSuccess(data);
  } catch (err) { showAuthErr(err.message); }
}

async function handleRegister(e) {
  e.preventDefault();
  const f = new FormData(e.target);
  if (!$('#regConsent')?.checked) return showAuthErr('Поставьте галочку согласия на обработку персональных данных');
  if (f.get('password') !== f.get('passwordRepeat')) return showAuthErr('Пароли не совпадают');
  try {
    const data = await api('/auth/register', { method: 'POST', body: {
      name: f.get('name'), phone: f.get('phone'),
      password: f.get('password'), passwordRepeat: f.get('passwordRepeat'), consent: true } });
    await onAuthSuccess(data);
  } catch (err) { showAuthErr(err.message); }
}

async function onAuthSuccess(data) {
  await activateNativeProfile(data.user,true);
  closeModal();
  renderAuthUI();
  toast('Добро пожаловать, ' + data.user.name + '! Корзина сохранена в аккаунте.', 'success');
  navigate('#/account?tab=fav');
  router();
}

async function logout() {
  if(Shop.cloudAccountsEnabled&&State.token==='cloud'){
    // Finish in-flight cart/likes sync before revoking the session.
    await Promise.allSettled([cartUpload,likesUpload]);
    try{await api('/cloud-auth/logout',{method:'POST'});}
    catch(e){console.warn('Не удалось завершить облачную сессию',e.message);}
    State.token=null;State.user=null;
    State.cloudSession=null;
    sessionStorage.removeItem('mtr_cloud_api_session');
    State.cart=storedJSON('mtr_cart',[]);
    State.favorites=storedJSON('mtr_fav',[]);
    updateCartBadge();updateFavBadge();
    localStorage.removeItem('mtr_token');localStorage.removeItem('mtr_user');
  }else if(State.localUser&&!Shop.customerAccountsEnabled){
    exitLocalProfile();
  }else{
    if(Shop.customerAccountsEnabled&&State.token==='session')
      await Promise.allSettled([cartUpload,likesUpload]);
    try { await api('/auth/logout', { method: 'POST' }); } catch (e) { console.warn(e.message); }
    State.token = null; State.user = null;
    localStorage.removeItem('mtr_token'); localStorage.removeItem('mtr_user');
    State.cart=storedJSON('mtr_cart',[]);
    State.favorites=storedJSON('mtr_fav',[]);
    updateCartBadge();updateFavBadge();
  }
  renderAuthUI();
  toast('Вы вышли из профиля');
  navigate('#/');
}

function renderAuthUI() {
  const local=!!State.localUser&&!Shop.customerAccountsEnabled&&!Shop.cloudAccountsEnabled;
  const authed = !!State.token&&(Shop.customerAccountsEnabled||Shop.cloudAccountsEnabled)||local;
  $('#authButtons').hidden = authed;
  $('#userMenu').hidden = !authed;
  if (authed) $('#userName').textContent = (local?State.localUser?.name:State.user?.name)?.split(' ')[0] || 'Кабинет';
}

// ============================================================
//  КОРЗИНА
// ============================================================

function addToCart(product,qty=1){
  const id=Number(product?.id),available=Math.max(0,Math.floor(Number(product?.stock)||0));
  const add=Math.floor(Number(qty));
  if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(add)||add<=0||available<=0){
    toast('Этот товар сейчас недоступен','error');return;
  }
  const existing=State.cart.find(i=>i.id===id);
  const current=existing?.quantity||0;
  const amount=Math.min(add,Math.max(0,available-current));
  if(amount<=0){toast('В корзине уже всё доступное количество','error');return;}
  if(existing){
    existing.quantity+=amount;existing.stock=available;existing.price=Number(product.price);existing.unit=productUnit(product);
  }else State.cart.push({
    id,name:product.name,price:Number(product.price),
    image:product.images?.[0]||'',quantity:amount,stock:available,unit:productUnit(product)
  });
  saveCart();
  toast('«'+product.name+'» — добавлено в корзину','success');
}
function addToCartFromCatalog(id){
  const product=CatalogCache.get(Number(id));
  if(product)addToCart(product);
  else toast('Откройте карточку товара и попробуйте снова','error');
}
function changeQty(id,delta){
  const item=State.cart.find(i=>i.id===id);
  if(!item)return;
  const next=item.quantity+delta;
  if(next>Math.max(0,Number(item.stock)||item.quantity)){
    toast('Больше товара сейчас нет в наличии','error');return;
  }
  if(next<=0)State.cart=State.cart.filter(i=>i.id!==id);
  else item.quantity=next;
  saveCart();renderCart();
}
function removeFromCart(id){State.cart=State.cart.filter(i=>i.id!==id);saveCart();renderCart();}
function cartTotal(){return State.cart.reduce((sum,item)=>sum+Number(item.price)*item.quantity,0);}
function openCart(){$('#cartOverlay').hidden=false;$('#cartDrawer').hidden=false;renderCart();}
function closeCart(){$('#cartOverlay').hidden=true;$('#cartDrawer').hidden=true;}
function renderCart(){
  const body=$('#cartItems'),foot=$('#cartFoot');
  if(!State.cart.length){
    body.innerHTML='<div class="empty">🪆<br>Корзина пуста.<br>Выберите понравившиеся ткани!</div>';
    foot.innerHTML='<button class="btn btn--ghost btn--block" onclick="navigate(\'#/catalog\');closeCart()">В каталог</button>';
    return;
  }
  body.innerHTML=State.cart.map(i=>`
    <div class="cart-item">
      <img src="${esc(i.image)}" alt="${esc(i.name)}">
      <div>
        <div class="cart-item__name">${esc(i.name)}</div>
        <div class="cart-item__price">${unitPrice(i)}</div>
        <div class="qty">
          <button aria-label="Уменьшить количество" onclick="changeQty(${i.id},-1)">−</button>
          <span>${itemQuantity(i,i.quantity)}</span>
          <button aria-label="Увеличить количество" onclick="changeQty(${i.id},1)">+</button>
        </div>
      </div>
      <button class="cart-item__remove" aria-label="Удалить товар" onclick="removeFromCart(${i.id})">🗑</button>
    </div>`).join('');
  foot.innerHTML=`
    <div class="cart-total"><span>Итого:</span> <b>${money(cartTotal())}</b></div>
    <div class="cart-actions">
      <button type="button" class="btn btn--primary btn--block btn--lg" onclick="closeCart();navigate('#/checkout')">Купить</button>
      <button type="button" class="btn btn--ghost btn--block btn--lg" onclick="closeCart();navigate('#/catalog')">Продолжить выбор</button>
    </div>`;
}

// ============================================================
//  ИЗБРАННОЕ
// ============================================================
function toggleFav(id) {
  id = Number(id);
  if (State.favorites.includes(id)) State.favorites = State.favorites.filter(f => f !== id);
  else State.favorites.push(id);
  saveFav();
  toast(State.favorites.includes(id)?'Добавлено в избранное':'Удалено из избранного');
  $$('.card__fav[data-fav="' + id + '"]').forEach(b=>{
    const active=State.favorites.includes(id);
    b.classList.toggle('active',active);
    b.setAttribute('aria-pressed',String(active));
    b.setAttribute('aria-label',active?'Убрать из избранного':'Добавить в избранное');
    b.title=active?'Убрать из избранного':'В избранное';
  });
  if(window.location.hash.startsWith('#/account?tab=fav'))router();
}

// ============================================================
//  КАРТОЧКА ТОВАРА (переиспользуемая)
// ============================================================
function productCard(p) {
  const inStock = p.stock > 0;
  CatalogCache.set(Number(p.id),p);
  const isFav = State.favorites.includes(p.id);
  return `
    <article class="card">
      <div class="card__media" onclick="navigate('#/product/${esc(p.slug)}')">
        <img src="${esc(p.images?.[0]||'')}" alt="${esc(p.name)}" loading="lazy">
        <span class="card__badge">${esc(p.category || "В наличии")}</span>
        <button type="button" class="card__fav ${isFav?'active':''}" data-fav="${p.id}" aria-pressed="${isFav}" aria-label="${isFav?'Убрать из избранного':'Добавить в избранное'}" title="${isFav?'Убрать из избранного':'В избранное'}" onclick="event.stopPropagation();toggleFav(${p.id})">♥</button>
      </div>
      <div class="card__body">
        <span class="card__cat">${esc(p.category)}</span>
        <div class="card__title" onclick="navigate('#/product/${esc(p.slug)}')">${esc(p.name)}</div>
        <div class="card__stock ${inStock?'in':'out'}">${inStock?'✓ В наличии':'Нет в наличии'}</div>
        <div class="card__foot">
          <span class="card__price">${unitPrice(p)}</span>
          <button class="btn btn--ghost btn--sm" onclick="navigate('#/product/${esc(p.slug)}')">Подробнее</button>
        </div>
        <button class="btn btn--primary btn--sm card__add" onclick="addToCartFromCatalog(${p.id})" ${inStock?'':'disabled'}>${inStock?'В корзину':'Нет в наличии'}</button>
      </div>
    </article>`;
}

// ============================================================
//  РОУТЕР
// ============================================================
const app = $('#app');
function navigate(hash) { window.location.hash = hash; }

function parseRoute() {
  const raw = window.location.hash.slice(1) || '/';
  const [path, query] = raw.split('?');
  const params = new URLSearchParams(query || '');
  return { path, params };
}

const routes = [
  { re: /^\/$/,                 render: renderHome },
  { re: /^\/catalog$/,          render: renderCatalog },
  { re: /^\/product\/(.+)$/,    render: (m) => renderProduct(m[1]) },
  { re: /^\/checkout$/,         render: renderCheckout },
  { re: /^\/payment-result$/,   render: (_,params) => renderPaymentResult(params.get('ref')) },
  { re: /^\/about$/,            render: renderAbout },
  { re: /^\/contacts$/,         render: renderContacts },
  { re: /^\/blog$/,             render: renderBlog },
  { re: /^\/sale$/,             render: renderSale },
  { re: /^\/b2b$/,              render: renderB2B },
  { re: /^\/returns$/,          render: renderReturns },
  { re: /^\/delivery$/,         render: renderDeliveryPayment },
  { re: /^\/privacy$/,          render: renderPrivacy },
  { re: /^\/account$/,          render: renderAccount }
];

async function router() {
  const { path, params } = parseRoute();
  window.scrollTo(0, 0);
  $$('.nav a').forEach(a => a.classList.toggle('active', a.getAttribute('href') === '#' + path));
  for (const r of routes) {
    const m = path.match(r.re);
    if (m) { app.innerHTML = '<div class="spinner">Загрузка…</div>'; try { await r.render(m, params); } catch (e) { app.innerHTML = `<div class="container section"><p class="empty">Ошибка: ${esc(e.message)}</p></div>`; } return; }
  }
  app.innerHTML = '<div class="container section"><div class="empty">Страница не найдена. <a href="#/" data-link style="color:var(--terra)">На главную</a></div></div>';
}
window.addEventListener('hashchange', router);

// ============================================================
//  СТРАНИЦА: ГЛАВНАЯ
// ============================================================
async function renderHome() {
  const popular = (await api('/products?limit=12')).items || [];
  app.innerHTML = `
    <section class="hero hero--fabric">
      <div class="container">
        <div class="hero__solo">
          <span class="hero__eyebrow">Чита · Забайкальский край</span>
          <h1>Ткани, в которые<br><span class="accent">легко влюбиться.</span></h1>
          <p class="hero__lead">Магазин тканей и фурнитуры «Матрёшка» в Чите. Выбирайте материалы для своих идей — с фотографиями, ценами и актуальным ассортиментом.</p>
          <div class="hero__cta">
            <button class="btn btn--primary btn--lg" onclick="navigate('#/catalog')">Смотреть каталог</button>
            <button class="btn btn--ghost btn--lg" onclick="navigate('#/contacts')">Адрес магазина</button>
          </div>
        </div>
        <div class="hero-v2-gallery" aria-label="Ткани из каталога">
          ${popular.slice(0,3).map((p,i)=>`<figure class="hero-v2-tile hero-v2-tile--${i}"><img src="${esc(p.images?.[0]||'')}" alt="${esc(p.name)}" loading="${i===0?'eager':'lazy'}"><figcaption>${esc(p.name)}</figcaption></figure>`).join('')}
        </div>
      </div>
    </section>

    <section class="section">
      <div class="container">
        <div class="features">
          <div class="feature"><div class="feature__icon">🧵</div><h3>Ткани на любой вкус</h3><p>От натуральных материалов до нарядных тканей для особых проектов.</p></div>
          <div class="feature"><div class="feature__icon">🎨</div><h3>Вдохновение для шитья</h3><p>Удобно сравнивайте фактуру, состав и цену материалов.</p></div>
          <div class="feature"><div class="feature__icon">📍</div><h3>В самом сердце Читы</h3><p>Магазин «Матрёшка», ул. Бутина, 44, помещение 1.</p></div>
          <div class="feature"><div class="feature__icon">⚡</div><h3>Удобный каталог</h3><p>Быстрый поиск, фильтры и загрузка товаров по страницам.</p></div>
        </div>
      </div>
    </section>

    <section class="section section--tint">
      <div class="container">
        <div class="section__head"><h2>Ткани в наличии</h2><p>Реальные товары из нашего каталога</p><div class="ornament"></div></div>
        <div class="products-grid">${popular.slice(0,8).map(productCard).join('')}</div>
        <div style="text-align:center;margin-top:34px"><button class="btn btn--gold btn--lg" onclick="navigate('#/catalog')">Весь каталог →</button></div>
      </div>
    </section>

    <section class="section section--contact">
      <div class="container v2-info-panel">
        <div>
          <span class="hero__eyebrow">Магазин в Чите</span>
          <h2>Подберите ткань для новой идеи</h2>
          <p>Изучайте фотографии, составы и цены прямо в каталоге. Уточнить характеристики и наличие можно у магазина «Матрёшка».</p>
          <div class="v2-info-actions">
            <a class="btn btn--primary btn--lg" href="#/catalog">Открыть каталог</a>
            <a class="btn btn--ghost btn--lg" href="tel:+79143592767">Позвонить в магазин</a>
          </div>
        </div>
        <div class="v2-address"><span>Ждём вас по адресу</span><strong>Чита, ул. Бутина, 44</strong><span>Помещение 1</span><a href="#/contacts">Контакты и расположение →</a></div>
      </div>
    </section>`;
}

// ============================================================
//  СТРАНИЦА: КАТАЛОГ
// ============================================================
let catalogFacets = null;
async function renderCatalog(_m, params) {
  // Render immediately: filters and products load independently.
  let filters={category:params.get('category')||'',material:'',minPrice:'',maxPrice:'',inStock:false};
  let currentPage=1,requestSerial=0;
  const pageSize=24;
  app.innerHTML = [
    '<div class="container page-head"><div class="breadcrumbs"><a href="#/" data-link>Главная</a> / Каталог</div>',
    '<h1>Каталог тканей и фурнитуры</h1><p style="color:var(--ink-soft)">Ткани продаются на метраж; цены тканей указаны за 1 метр.</p></div>',
    '<div class="container section" style="padding-top:20px"><div class="catalog"><aside class="filters">',
    '<h3>Фильтры</h3><div id="v2Filters">Загружаем фильтры…</div></aside><div>',
    '<div class="catalog__head"><span class="catalog__count" id="catCount" aria-live="polite">Загружаем товары…</span></div>',
    '<div class="products-grid" id="catGrid"><div class="v2-loading">Загружаем каталог…</div></div>',
    '<nav class="v2-pages" id="v2Pages" aria-label="Страницы каталога"></nav></div></div></div>'
  ].join('');
  const grid=$('#catGrid'),counter=$('#catCount'),pages=$('#v2Pages'),filterBox=$('#v2Filters');
  const active=()=>$('#catGrid')===grid;
  async function loadPage(page=1){
    currentPage=page;
    const req=++requestSerial;
    grid.innerHTML='<div class="v2-loading">Загружаем товары…</div>';
    counter.textContent='Загружаем товары…';pages.innerHTML='';
    const q=new URLSearchParams({page:String(currentPage),limit:String(pageSize)});
    if(filters.category)q.set('category',filters.category);
    if(filters.material)q.set('material',filters.material);
    if(filters.minPrice!=='')q.set('minPrice',filters.minPrice);
    if(filters.maxPrice!=='')q.set('maxPrice',filters.maxPrice);
    if(filters.inStock)q.set('inStock','1');
    try{
      const data=await api('/products?'+q.toString());
      if(!active()||req!==requestSerial)return;
      const items=Array.isArray(data.items)?data.items:[];
      const total=Number(data.total)||0;
      const count=Math.max(1,Number(data.pages)||1);
      counter.textContent='Найдено товаров: '+total;
      grid.innerHTML=items.length?items.map(productCard).join(''):'<div class="empty">Ничего не найдено.</div>';
      if(count>1){
        const nums=[...new Set([1,count,currentPage-1,currentPage,currentPage+1].filter(n=>n>=1&&n<=count))].sort((a,b)=>a-b);
        let html='<button data-page="'+Math.max(1,currentPage-1)+'" '+(currentPage<=1?'disabled':'')+'>‹</button>';
        nums.forEach((n,i)=>{
          if(i && n-nums[i-1]>1)html+='<span>…</span>';
          html+='<button data-page="'+n+'" '+(n===currentPage?'aria-current="page"':'')+'>'+n+'</button>';
        });
        html+='<button data-page="'+Math.min(count,currentPage+1)+'" '+(currentPage>=count?'disabled':'')+'>›</button>';
        pages.innerHTML=html;
        pages.querySelectorAll('button[data-page]').forEach(btn=>btn.addEventListener('click',()=>{
          if(btn.disabled)return;loadPage(Number(btn.dataset.page));
          window.scrollTo({top:0,behavior:'smooth'});
        }));
      }
    }catch(e){
      if(!active()||req!==requestSerial)return;
      counter.textContent='Не удалось загрузить товары';
      grid.innerHTML='<div class="empty">'+esc(e.message)+' <button id="v2Retry" class="btn btn--primary">Повторить</button></div>';
      $('#v2Retry')?.addEventListener('click',()=>loadPage(currentPage));
    }
  }
  loadPage(); // Start before filters finish downloading.
  (async()=>{
    try{
      const facets=catalogFacets||await api('/products/facets');
      if(!active())return;
      catalogFacets=facets;
      let html='<div class="filter-group"><h4>Категория</h4><label><input type="radio" name="category" value="" '+(!filters.category?'checked':'')+'> Все</label>';
      html+=facets.categories.map(c=>'<label><input type="radio" name="category" value="'+esc(c)+'" '+(filters.category===c?'checked':'')+'> '+esc(c)+'</label>').join('');
      html+='</div><div class="filter-group"><h4>Материал</h4><label><input type="radio" name="material" value="" checked> Любой</label>';
      html+=facets.materials.map(m=>'<label><input type="radio" name="material" value="'+esc(m)+'"> '+esc(m)+'</label>').join('');
      html+='</div><div class="filter-group"><h4>Цена, ₽</h4><div class="price-range">';
      html+='<input type="number" id="minPrice" min="0" placeholder="от"><span>—</span><input type="number" id="maxPrice" min="0" placeholder="до"></div></div>';
      html+='<div class="filter-group"><label><input type="checkbox" id="inStock"> Только в наличии</label></div>';
      html+='<button class="btn btn--primary btn--block" id="applyFilters">Применить</button>';
      html+='<button class="btn btn--link btn--block" id="resetFilters">Сбросить</button>';
      filterBox.innerHTML=html;
      function sync(){
        filters={
          category:$('input[name="category"]:checked',filterBox)?.value||'',
          material:$('input[name="material"]:checked',filterBox)?.value||'',
          minPrice:$('#minPrice',filterBox)?.value||'',
          maxPrice:$('#maxPrice',filterBox)?.value||'',
          inStock:$('#inStock',filterBox)?.checked||false
        };
        loadPage(1);
      }
      $('#applyFilters',filterBox).addEventListener('click',sync);
      $$('input[type="radio"],input[type="checkbox"]',filterBox).forEach(e=>e.addEventListener('change',sync));
      $('#resetFilters',filterBox).addEventListener('click',()=>{
        filters={category:'',material:'',minPrice:'',maxPrice:'',inStock:false};
        filterBox.querySelector('input[name="category"][value=""]').checked=true;
        filterBox.querySelector('input[name="material"][value=""]').checked=true;
        $('#minPrice',filterBox).value='';$('#maxPrice',filterBox).value='';$('#inStock',filterBox).checked=false;
        loadPage(1);
      });
    }catch(e){
      if(active())filterBox.innerHTML='<p class="empty">Фильтры временно недоступны. Каталог можно просматривать.</p>';
    }
  })();
}

// ============================================================
//  СТРАНИЦА: ТОВАР
// ============================================================
async function renderProduct(slug) {
  const { product: p, related, reviews } = await api('/products/' + encodeURIComponent(slug));
  const inStock = p.stock > 0;
  const avg = reviews.length ? (reviews.reduce((s,r)=>s+r.rating,0)/reviews.length).toFixed(1) : null;
  app.innerHTML = `
    <div class="container page-head">
      <div class="breadcrumbs"><a href="#/" data-link>Главная</a> / <a href="#/catalog" data-link>Каталог</a> / ${esc(p.name)}</div>
    </div>
    <div class="container section" style="padding-top:16px">
      <div class="product">
        <div class="gallery">
          <div class="gallery__main"><img id="galMain" src="${esc(p.images?.[0]||'')}" alt="${esc(p.name)}"></div>
          ${p.images.length>1?`<div class="gallery__thumbs">${p.images.map((img,i)=>`<img src="${esc(img)}" class="${i===0?'active':''}" onclick="document.getElementById('galMain').src=this.src;document.querySelectorAll('.gallery__thumbs img').forEach(t=>t.classList.remove('active'));this.classList.add('active')">`).join('')}</div>`:''}
        </div>
        <div class="product__info">
          <span class="card__cat">${esc(p.category)}</span>
          <h1>${esc(p.name)}</h1>
          ${avg?`<div class="review__stars">${'★'.repeat(Math.round(avg))}<span style="color:var(--ink-soft);font-size:14px"> ${avg} · ${reviews.length} отзыв(ов)</span></div>`:''}
          <div class="product__price">${unitPrice(p)}</div>
          <div class="product__stock" style="color:${inStock?'var(--green)':'var(--hohloma)'}">${inStock?'✓ В наличии ('+itemQuantity(p,p.stock)+')':'Нет в наличии'}</div>
          <div class="product__actions">
            ${Shop.acceptingOrders?'':'<span class="v2-purchase-note">Поможем с выбором ткани и условиями покупки по телефону.</span>'}
            <button class="btn btn--primary" id="addCartBtn" ${inStock?'':'disabled'}>В корзину</button>
            <button class="btn btn--ghost" id="buyNowBtn" ${inStock?'':'disabled'}>${Shop.acceptingOrders?'Купить сейчас':'Заказать по телефону'}</button>
            
            <button type="button" class="btn btn--ghost card__fav ${State.favorites.includes(p.id)?'active':''}" data-fav="${p.id}" aria-pressed="${State.favorites.includes(p.id)}" aria-label="Добавить или убрать из избранного" onclick="toggleFav(${p.id})" style="width:auto">♥</button>
          </div>
          <div class="product__section"><h3>Описание</h3><p>${esc(p.description)}</p></div>
          ${p.composition?`<div class="product__section"><h3>Состав и материалы</h3><p>${esc(p.composition)}</p></div>`:''}
          <div class="product__section">
            ${p.material?`<span class="tag">Состав: ${esc(p.material)}</span>`:''}
            ${p.width?`<span class="tag">Ширина: ${esc(p.width)}</span>`:''}

          </div>
        </div>
      </div>

      ${related.length?`
      <div class="section__head" style="text-align:left"><h2 style="font-size:28px">Похожие товары</h2></div>
      <div class="products-grid">${related.map(productCard).join('')}</div>`:''}

      <div class="section" style="padding-bottom:0">
        <div class="section__head" style="text-align:left"><h2 style="font-size:28px">Отзывы</h2></div>
        <div id="reviewsList">
          ${reviews.length?reviews.map(r=>`<div class="review" style="margin-bottom:14px"><div class="review__stars">${'★'.repeat(r.rating)}</div><p class="review__text">${esc(r.text)}</p><div class="review__author">${esc(r.author_name)}</div></div>`).join(''):'<p class="empty">Пока нет отзывов. Будьте первым!</p>'}
        </div>
        <p class="v2-purchase-note">Отзывы публикуются после проверки магазином.</p>
        <form id="reviewForm" class="v2-review-form" style="margin-top:12px">
          <label>Ваша оценка <select name="rating"><option value="5">5 ★</option><option value="4">4 ★</option><option value="3">3 ★</option><option value="2">2 ★</option><option value="1">1 ★</option></select></label>
          <div class="form-row"><label>Отзыв о покупке</label><textarea name="text" placeholder="Поделитесь впечатлением" required minlength="5"></textarea></div>
          <button type="submit" class="btn btn--ghost">Отправить на проверку</button>
        </form>
      </div>
    </div>`;

  $('#addCartBtn')?.addEventListener('click', () => addToCart(p));
  $('#buyNowBtn')?.addEventListener('click', () => { if(Shop.acceptingOrders){addToCart(p);navigate('#/checkout');} else {window.location.href='tel:+79143592767';} });
  $('#reviewForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    if (!State.token) { authModal('login'); return; }
    const f = new FormData(e.target);
    try {
      await api('/products/' + p.id + '/reviews', { method: 'POST',
        body: { rating: f.get('rating'), text: f.get('text'), name: f.get('name') } });
      toast('Отзыв отправлен на проверку!', 'success');
      renderProduct(slug);
    } catch (err) { toast(err.message, 'error'); }
  });
}

// ============================================================
//  СТРАНИЦА: ОФОРМЛЕНИЕ ЗАКАЗА
// ============================================================
function cartOrderFingerprint(){
  return JSON.stringify(State.cart.map(x=>[x.id,x.quantity]).sort((a,b)=>a[0]-b[0]));
}
function pendingOrder(){
  try{return JSON.parse(sessionStorage.getItem('mtr_v2_pending_order')||'null');}catch{return null;}
}
function goToBank(value){
  const u=new URL(value);
  if(u.protocol!=='https:'||u.username||u.password||u.port||!['payment.alfabank.ru','pay.alfabank.ru'].includes(u.hostname))
    throw new Error('Некорректная ссылка на оплату');
  window.location.assign(u.href);
}
async function renderPaymentResult(ref){
  if(!ref||! /^[a-f0-9-]{36}$/i.test(ref)){
    app.innerHTML='<div class="container section"><p>Не удалось найти номер платежа.</p><a href="#/catalog">В каталог</a></div>';return;
  }
  app.innerHTML='<div class="container section"><div class="spinner">Проверяем оплату…</div></div>';
  let result;
  try{result=await api('/orders/payment/'+encodeURIComponent(ref));}
  catch(e){
    app.innerHTML='<div class="container section"><div class="info-block"><h2>Проверка оплаты временно недоступна</h2><p>Не оплачивайте повторно. Попробуйте обновить страницу позже.</p><button class="btn btn--primary" id="paymentRefresh">Проверить снова</button></div></div>';
    $('#paymentRefresh').onclick=()=>renderPaymentResult(ref);return;
  }
  const paid=result.paymentStatus==='Оплачен';
  const refunded=result.paymentStatus==='Возврат';
  const pending=pendingOrder();
  if((paid||refunded||result.cancelled)&&pending&&pending.ref===ref){
    if(paid&&pending.fingerprint===cartOrderFingerprint()){State.cart=[];saveCart();}
    sessionStorage.removeItem('mtr_v2_pending_order');
  }
  const title=paid?'Заказ оплачен':refunded?'Оплата возвращена':result.cancelled?'Заказ отменён':'Ожидаем подтверждения оплаты';
  const description=paid?'Спасибо! Мы получили подтверждение от банка.':refunded?'Возврат подтверждён банком.':result.cancelled?'Платёж отменён. Вы можете оформить новый заказ.':'Если вы уже оплатили, не проводите платёж повторно. Проверьте статус через некоторое время.';
  app.innerHTML=`<div class="container page-head"><h1>${title}</h1></div>
    <div class="container section"><div class="info-block"><h2>Заказ №${esc(result.orderId)}</h2><p>${description}</p><p class="product__price">${money(result.total)}</p>
    ${!paid&&!refunded&&!result.cancelled?`<button class="btn btn--primary" id="paymentRefresh">Проверить статус</button> ${result.paymentUrl?'<button class="btn btn--ghost" id="paymentRetry">Открыть страницу оплаты</button>':''}`:''}
    <a class="btn btn--ghost" href="#/catalog">В каталог</a></div></div>`;
  $('#paymentRefresh')?.addEventListener('click',()=>renderPaymentResult(ref));
  $('#paymentRetry')?.addEventListener('click',()=>{try{goToBank(result.paymentUrl);}catch(e){toast(e.message,'error');}});
}
async function renderCheckout() {
  const existing=pendingOrder();
  if(existing?.ref&&existing.fingerprint===cartOrderFingerprint()){
    navigate('#/payment-result?ref='+encodeURIComponent(existing.ref));return;
  }
  if (State.cart.length === 0) {
    app.innerHTML = `<div class="container section"><div class="empty">Корзина пуста.<br><button class="btn btn--primary" style="margin-top:16px" onclick="navigate('#/catalog')">В каталог</button></div></div>`;
    return;
  }
  const acceptingOrders = Shop.acceptingOrders;
  const online = acceptingOrders && Shop.paymentsOnline;
  const u = State.user || {};
  app.innerHTML = `
    <div class="container page-head"><h1>Оформление заказа</h1></div>
    <div class="container section" style="padding-top:16px">
      <div class="checkout-grid">
        <form id="checkoutForm">
          <div class="info-block">
            <h3>Контактные данные</h3>
            <div class="form-row"><label>Имя*</label><input name="customerName" autocomplete="name" maxlength="150" value="${acceptingOrders?esc(u.name||''):''}" required ${acceptingOrders?'':'disabled'}></div>
            <div class="form-row"><label>Телефон*</label><input name="customerPhone" type="tel" autocomplete="tel" maxlength="24" value="${acceptingOrders?esc(u.phone||''):''}" placeholder="+7 914 000-00-00" required ${acceptingOrders?'':'disabled'}></div>
          </div>

          <div class="info-block">
            <h3>Способ получения</h3>
            <label class="radio-card"><input type="radio" name="receiving" value="pickup" checked><span><b>Самовывоз</b><small>г. Чита, ул. Бутина, 44, помещение 1. Пн–сб, 12:00–18:00; воскресенье — уточняйте по телефону.</small></span></label>
            <label class="radio-card"><input type="radio" name="receiving" value="delivery"><span><b>Доставка по России</b><small>Доставку оплачивает покупатель при получении.</small></span></label>
            <div id="deliveryFields" hidden>
              <h4 style="margin:16px 0 8px">Служба доставки</h4>
              <label class="radio-card"><input type="radio" name="carrier" value="Почта России" checked disabled><span><b>Почта России</b></span></label>
              <label class="radio-card"><input type="radio" name="carrier" value="СДЭК" disabled><span><b>СДЭК</b></span></label>
              <div class="form-row"><label for="deliveryCity">Город / населённый пункт*</label><input id="deliveryCity" name="deliveryCity" autocomplete="address-level2" maxlength="150" placeholder="Например, Иркутск" disabled></div>
              <div class="form-row"><label for="deliveryAddress">Адрес получения*</label><input id="deliveryAddress" name="deliveryAddress" maxlength="400" placeholder="Адрес почтового отделения и индекс" disabled></div>
              <p class="form-hint" id="deliveryHint">Укажите адрес почтового отделения и индекс.</p>
            </div>
            <a href="#/delivery" data-link>Условия доставки и самовывоза</a>
          </div>

          <div class="info-block">
            <h3>Оплата</h3>
            ${!acceptingOrders?'<p class="form-hint">Онлайн-оплата пока недоступна.</p>':online?`<label class="radio-card"><input type="radio" name="payment" value="Онлайн" checked><span><b>Онлайн</b><small>Оплата на защищённой странице банка.</small></span></label>`:`
            <label class="radio-card"><input type="radio" name="payment" value="При получении" checked><span><b>При получении</b><small>Согласуйте условия оплаты с магазином при подтверждении заказа</small></span></label>
            <label class="radio-card"><input type="radio" name="payment" value="Согласовать с магазином"><span><b>Согласовать с магазином</b><small>Менеджер свяжется с вами после оформления заказа</small></span></label>
            <p class="form-hint">Способ оплаты согласуется при подтверждении заказа. До согласования с магазином не переводите деньги.</p>`}
          </div>

          <div class="info-block">
            <h3>Дополнительно</h3>
            
            <div class="form-row"><label>Комментарий к заказу</label><textarea name="comment" maxlength="2000" placeholder="Пожелания по заказу, удобное время доставки…" ${acceptingOrders?'':'disabled'}></textarea></div>
          </div>
          <label class="checkbox-row consent-row"><input id="orderConsent" type="checkbox" required ${acceptingOrders?'':'disabled'}><span>Согласен(на) на обработку данных для оформления заказа согласно <a href="#/privacy" data-link>политике конфиденциальности</a></span></label>
        </form>

        <aside class="filters checkout-summary">
          <h3>Ваш заказ</h3>
          <div id="checkoutItems"></div>
          <div class="cart-total" style="margin-top:16px"><span>Стоимость товаров:</span> <b id="checkoutTotal">${money(cartTotal())}</b></div>
          <p class="form-hint">Стоимость товаров указана без доставки. Доставку оплачивает покупатель в пункте выдачи; условия и сроки зависят от выбранной службы.</p>
          <button type="button" class="btn btn--primary btn--block btn--lg" id="placeOrderBtn" ${acceptingOrders?'':'disabled'}>${online||!acceptingOrders?'Оплатить':'Отправить заказ'}</button>
          <p class="form-hint" role="status" style="text-align:center">${!acceptingOrders?'Онлайн-оплата недоступна. Выбранные товары останутся в корзине.':online?'Вы перейдёте на страницу оплаты.':'Отправка заявки не означает проведение платежа.'}</p>
          ${!acceptingOrders?'<button type="button" class="btn btn--ghost btn--block" onclick="openCart()">Вернуться в корзину</button>':''}
        </aside>
      </div>
    </div>`;

  function renderSummary() {
    $('#checkoutItems').innerHTML = State.cart.map(i => `
      <div style="display:flex;justify-content:space-between;font-size:14px;padding:6px 0;border-bottom:1px solid var(--cream-2)">
        <span>${esc(i.name)} × ${itemQuantity(i,i.quantity)}</span><b>${money(i.price*i.quantity)}</b></div>`).join('');
    $('#checkoutTotal').textContent = money(cartTotal());
  }
  renderSummary();
  const form = $('#checkoutForm');
  function updateDelivery(){
    const shipped = $('input[name="receiving"]:checked').value === 'delivery';
    const fields = $('#deliveryFields');
    fields.hidden = !shipped;
    fields.style.display = shipped ? '' : 'none';
    $$('input[name="carrier"]').forEach(r=>r.disabled=!shipped);
    for(const input of [form.deliveryCity,form.deliveryAddress]){
      input.disabled=!shipped;
      input.required=shipped;
    }
    const post=$('input[name="carrier"]:checked').value==='Почта России';
    form.deliveryAddress.placeholder=post?'Адрес почтового отделения и индекс':'Адрес пункта выдачи СДЭК';
    $('#deliveryHint').textContent=post?'Укажите адрес почтового отделения и индекс.':'Укажите адрес удобного пункта выдачи СДЭК.';
  }
  $$('input[name="receiving"], input[name="carrier"]').forEach(r=>r.addEventListener('change',updateDelivery));
  updateDelivery();
  form.addEventListener('submit',e=>{e.preventDefault();if(acceptingOrders)$('#placeOrderBtn').click();});
  $('#placeOrderBtn').addEventListener('click', async () => {
    if(!acceptingOrders||$('#placeOrderBtn').disabled)return;
    if (!form.customerName.value.trim() || !form.customerPhone.value.trim()) {
      return toast('Заполните имя и телефон', 'error');
    }
    const shipped = $('input[name="receiving"]:checked').value === 'delivery';
    const delivery = shipped ? $('input[name="carrier"]:checked').value : 'Самовывоз';
    const payment = $('input[name="payment"]:checked').value;
    if (shipped && form.deliveryCity.value.trim().length<2) {
      return toast('Укажите город или населённый пункт', 'error');
    }
    if (shipped && form.deliveryAddress.value.trim().length<5) {
      return toast('Укажите адрес получения', 'error');
    }
    if (!$('#orderConsent').checked) return toast('Подтвердите согласие на обработку данных', 'error');
    const fingerprint = cartOrderFingerprint();
    let pending = null;
    try { pending = JSON.parse(sessionStorage.getItem('mtr_v2_pending_order')||'null'); } catch {}
    if (!pending || pending.fingerprint !== fingerprint) pending = {fingerprint,key:crypto.randomUUID()};
    sessionStorage.setItem('mtr_v2_pending_order',JSON.stringify(pending));
    const submitButton = $('#placeOrderBtn'); submitButton.disabled=true;
    const body = {
      idempotencyKey:pending.key, consent:true,
      customerName: form.customerName.value, customerPhone: form.customerPhone.value,
      deliveryMethod: delivery, deliveryCity: shipped?form.deliveryCity.value.trim():'',
      deliveryAddress: shipped?form.deliveryAddress.value.trim():'',
      paymentMethod: payment, comment: form.comment.value,
      items: State.cart.map(i => ({ id: i.id, quantity: i.quantity }))
    };
    try {
      const res = await api('/orders', { method: 'POST', body });
      if(payment==='Онлайн'){
        if(!res.paymentRef)throw new Error('Не удалось получить номер платежа. Повторите проверку позже.');
        pending.ref=res.paymentRef;
        sessionStorage.setItem('mtr_v2_pending_order',JSON.stringify(pending));
        navigate('#/payment-result?ref='+encodeURIComponent(res.paymentRef));
        if(res.paymentUrl)goToBank(res.paymentUrl);
        return;
      }
      State.cart = []; saveCart(); sessionStorage.removeItem('mtr_v2_pending_order');
      openModal(`
        <div style="text-align:center">
          <div style="font-size:64px">🎉</div>
          <h2>Заказ №${res.orderId} оформлен!</h2>
          <p style="color:var(--ink-soft);margin:14px 0">Заявка сохранена. Магазин свяжется с вами для подтверждения наличия, доставки и оплаты.</p>
          <p class="product__price">${money(res.total)}</p>
          <button class="btn btn--primary btn--lg" style="margin-top:16px" onclick="closeModal();navigate('#/')">На главную</button>
        </div>`);
    } catch (err) { toast(err.message, 'error'); }
    finally { submitButton.disabled=false; }
  });
}

// ============================================================
//  СТРАНИЦА: О НАС
// ============================================================
function renderAbout() {
  app.innerHTML = `
    <div class="container page-head"><div class="breadcrumbs"><a href="#/" data-link>Главная</a> / О нас</div><h1>О магазине «Матрёшка»</h1></div>
    <div class="container section" style="padding-top:16px">
      <div class="info-block">
        <h2>Ткани и фурнитура в Чите</h2>
        <p>«Матрёшка» — магазин тканей и фурнитуры по адресу г. Чита, ул. Бутина, 44, помещение 1.</p>
        <p>В каталоге можно посмотреть фотографии тканей, узнать их состав, цену и наличие. В нашем каталоге удобно изучать ассортимент, сравнивать характеристики и выбирать ткани для шитья.</p>
      </div>
      <div class="features" style="margin-top:30px">
        <div class="feature"><div class="feature__icon">🧵</div><h3>Каталог тканей</h3><p>Фотографии, состав и цена каждого товара.</p></div>
        <div class="feature"><div class="feature__icon">🎨</div><h3>Поиск по материалу</h3><p>Фильтры по ткани, материалу и стоимости.</p></div>
        <div class="feature"><div class="feature__icon">📍</div><h3>Магазин в Чите</h3><p>ул. Бутина, 44, помещение 1.</p></div>
        <div class="feature"><div class="feature__icon">☎</div><h3>Есть вопросы?</h3><p>Уточнить детали можно по телефону магазина.</p></div>
      </div>
      <div style="text-align:center;margin-top:36px"><a class="btn btn--primary btn--lg" href="#/catalog">Перейти в каталог</a></div>
    </div>`;
}

// ============================================================
//  СТРАНИЦА: КОНТАКТЫ
// ============================================================
function renderContacts() {
  app.innerHTML = `
    <div class="container page-head"><div class="breadcrumbs"><a href="#/" data-link>Главная</a> / Контакты</div><h1>Контакты</h1></div>
    <div class="container section" style="padding-top:16px">
      <div class="contact-grid">
        <div class="info-block">
          <h2>Магазин тканей «Матрёшка»</h2>
          <h3>📍 Адрес</h3><p>г. Чита, ул. Бутина, 44, помещение 1</p>
          <h3>🕒 Время работы</h3><p>Понедельник–суббота: 12:00–18:00 (местное время).<br>Воскресенье: уточняйте по телефону.</p>
          <h3>📞 Телефон</h3><p><a href="tel:+79143592767" style="color:var(--terra);font-weight:700;font-size:20px">+7 914 359-27-67</a></p>
          <p>Уточните по телефону наличие, характеристики тканей, условия покупки и возможность самовывоза. Мы поможем выбрать подходящий материал.</p>
          <p><a class="btn btn--primary" href="#/catalog">Открыть каталог</a></p>
        </div>
        <div class="map-embed">
          <iframe loading="lazy" src="https://yandex.ru/map-widget/v1/?ll=113.501049%2C52.033635&z=16&text=Чита%20улица%20Бутина%2044" title="Карта — ул. Бутина, 44, Чита"></iframe>
        </div>
      </div>
    </div>`;
}

// ============================================================
//  СТРАНИЦА: БЛОГ
// ============================================================
function renderBlog() {
  const tips = [
    {icon:'🧵',title:'Выбирайте ткань под задачу',text:'Для начала определитесь с изделием: платье, брюки или верхняя одежда. Сравните состав, плотность, пластичность и фактуру материалов.'},
    {icon:'📏',title:'Учитывайте ширину полотна',text:'При расчёте расхода ткани обратите внимание на её ширину, направление рисунка, припуски и особенности выкройки.'},
    {icon:'🔎',title:'Изучайте состав',text:'Состав подсказывает особенности материала, но комфорт и поведение ткани зависят также от переплетения и отделки. Смотрите характеристики конкретного товара.'},
    {icon:'🧺',title:'Проверьте рекомендации по уходу',text:'Перед стиркой и утюжкой проверьте маркировку ткани. Если информации недостаточно, уточните у магазина и протестируйте обработку на небольшом образце.'}
  ];
  app.innerHTML = `
    <div class="container page-head"><div class="breadcrumbs"><a href="#/" data-link>Главная</a> / Советы</div><h1>Советы по выбору ткани</h1><p style="color:var(--ink-soft)">Полезные подсказки перед покупкой и пошивом</p></div>
    <div class="container section" style="padding-top:16px">
      <div class="blog-grid">
        ${tips.map(p=>`<article class="blog-card"><div class="blog-card__art">${p.icon}</div><div class="blog-card__body"><h3>${p.title}</h3><p>${p.text}</p></div></article>`).join('')}
      </div>
      <p style="text-align:center;margin-top:24px"><a class="btn btn--primary" href="#/catalog">Подобрать ткань</a></p>
    </div>`;
}
// ============================================================
//  СТРАНИЦА: АКЦИИ
// ============================================================
function renderSale() {
  app.innerHTML = `
    <div class="container page-head"><div class="breadcrumbs"><a href="#/" data-link>Главная</a> / Специальные предложения</div><h1>Специальные предложения</h1></div>
    <div class="container section" style="padding-top:16px">
      <div class="info-block">
        <h2>Уточняйте действующие акции в магазине</h2>
        <p>Доступность скидок и оптовых условий уточняйте непосредственно у магазина «Матрёшка». На сайте показываются актуальные цены каталога, без автоматических промокодов.</p>
        <p>Адрес: Чита, ул. Бутина, 44, пом. 1. Телефон: <a href="tel:+79143592767">+7 914 359-27-67</a>.</p>
      </div>
      <div style="text-align:center;margin-top:30px"><button class="btn btn--primary btn--lg" onclick="navigate('#/catalog')">Перейти в каталог</button></div>
    </div>`;
}

// ============================================================
//  СТРАНИЦА: ОПТОВИКАМ (B2B)
// ============================================================
function renderB2B() {
  app.innerHTML = `
    <div class="container page-head"><div class="breadcrumbs"><a href="#/" data-link>Главная</a> / Оптовикам</div><h1>Оптовым покупателям</h1></div>
    <div class="container section" style="padding-top:16px">
      <div class="contact-grid">
        <div class="info-block">
          <h2>Сотрудничество</h2>
          <p>Обсуждаем поставки тканей и фурнитуры для ателье, мастерских, дизайнеров и других организаций. Расскажите, какие материалы и объём вас интересуют.</p>
          <h3>Как обсудить сотрудничество</h3>
          <p>Укажите интересующие ткани, объём и удобный способ связи. Наличие, цены, сроки и условия согласуются индивидуально.</p>
          <p>Также можно позвонить нам: <a href="tel:+79143592767">+7 914 359-27-67</a>.</p>
        </div>
        <div class="info-block">
          <h3>Заявка на сотрудничество</h3>
          <div class="form-error" id="b2bErr" hidden></div>
          <form id="b2bForm">
            <div class="form-row"><label>Компания</label><input name="company" placeholder="Название организации"></div>
            <div class="form-row"><label>Контактное лицо*</label><input name="name" required></div>
            <div class="form-row"><label>Телефон*</label><input name="phone" type="tel" placeholder="+7 914 000-00-00" required></div>
            <div class="form-row"><label>Комментарий</label><textarea name="message" placeholder="Какие ткани и в каком количестве вас интересуют?" required minlength="4"></textarea></div>
            <label class="checkbox-row consent-row"><input type="checkbox" name="consent" required><span>Согласен(на) на обработку данных из заявки согласно <a href="#/privacy" data-link>информации об обработке персональных данных</a></span></label>
            <button class="btn btn--primary btn--block btn--lg" type="submit">Отправить заявку</button>
          </form>
        </div>
      </div>
    </div>`;
  $('#b2bForm').addEventListener('submit', async e => {
    e.preventDefault();
    const f = new FormData(e.target);
    try { await api('/b2b', { method: 'POST', body: { company: f.get('company'), name: f.get('name'), phone: f.get('phone'), message: f.get('message'), consent:f.get('consent')==='on' } });
      toast('Заявка отправлена! Мы свяжемся с вами.', 'success'); e.target.reset(); }
    catch (err) { const el=$('#b2bErr'); el.textContent=err.message; el.hidden=false; }
  });
}

// ============================================================
//  ДОСТАВКА И ОПЛАТА: информация для покупателей и эквайринга
// ============================================================
function renderDeliveryPayment() {
  app.innerHTML = `
    <div class="container page-head"><div class="breadcrumbs"><a href="#/" data-link>Главная</a> / Доставка и оплата</div><h1>Доставка и оплата</h1></div>
    <div class="container section" style="padding-top:16px"><div class="info-block" style="max-width:900px">
      <h2>Доставка по России</h2>
      <p>Отправляем заказы Почтой России и СДЭК. Условия и сроки доставки зависят от выбранной службы. Покупатель оплачивает доставку отдельно при получении заказа в пункте выдачи.</p>
      <h2>Самовывоз</h2>
      <p>Оплаченный заказ можно забрать с понедельника по субботу, с 12:00 до 18:00 (местное время), по адресу: г. Чита, ул. Бутина, д. 44, помещение 1. Возможность самовывоза в воскресенье уточняйте по телефону магазина.</p>
      <h2>Подготовка заказа</h2>
      <p>Перед отправкой фотографируем или снимаем на видео товар и его состояние, чтобы проверить комплектность и зафиксировать состояние товара. Это не ограничивает законные права покупателя.</p>
      <h2>Оплата</h2>
      <p>Ткани продаются в метрах. Цена ткани указана за 1 метр, без стоимости доставки.</p>
      <p>Точная сумма, способ и момент оплаты подтверждаются магазином перед покупкой. Не переводите деньги на незнакомые реквизиты и не передавайте данные карты по телефону или в сообщениях.</p>
      <p>Для вопросов о выборе товара, оплате или доставке позвоните <a href="tel:+79143592767">+7 914 359-27-67</a>.</p>
      <p><a class="btn btn--primary" href="#/catalog">Выбрать ткани</a> <a class="btn btn--ghost" href="#/returns">Возврат и обмен</a></p>
    </div></div>`;
}
// ============================================================
//  СТРАНИЦА: ВОЗВРАТ И ГАРАНТИЯ
// ============================================================
function renderReturns() {
  app.innerHTML = `
    <div class="container page-head"><div class="breadcrumbs"><a href="#/" data-link>Главная</a> / Возвраты</div><h1>Возврат и обмен</h1></div>
    <div class="container section" style="padding-top:16px"><div class="info-block">
      <h2>Заказы через интернет-магазин</h2>
      <p>По статье 26.1 Закона РФ «О защите прав потребителей» отказаться от товара надлежащего качества можно до его получения или в течение 7 дней после него. Если порядок и сроки возврата не были сообщены в письменной форме при доставке, срок составляет 3 месяца с момента получения.</p>
      <p>Для возврата должны быть сохранены внешний вид товара и его потребительские свойства. Покупку можно подтвердить чеком либо другими доказательствами. Оплата возвращается не позднее 10 дней с даты предъявления требования, за вычетом предусмотренных законом расходов продавца на доставку возвращаемого товара от покупателя.</p>
      <p>Исключение касается качественных товаров с индивидуально-определёнными свойствами, которыми может пользоваться только конкретный покупатель. Сам по себе отпуск ткани на метраж не означает автоматического отказа в возврате интернет-заказа.</p>
      <h2>Покупки в магазине</h2>
      <p>Ткань надлежащего качества, купленная непосредственно в магазине на метраж, не подлежит обмену согласно статье 25 Закона РФ «О защите прав потребителей» и пункту 4 перечня, утверждённого Постановлением Правительства РФ от 30.05.2026 № 657.</p>
      <h2>Если обнаружен недостаток</h2>
      <p>Покупатель вправе предъявить предусмотренные законом требования в отношении товара ненадлежащего качества. Фото- и видеосъёмка товара перед отправкой не ограничивает эти права.</p>
      <h2>Как обратиться за возвратом</h2>
      <p>Свяжитесь с нами по телефону <a href="tel:+79143592767">+7 914 359-27-67</a>, сообщите номер заказа (если имеется) и причину обращения. Можно вернуть товар лично или направить его дистанционно перевозчиком либо почтой способом, позволяющим проверить его состояние при получении магазином. Расходы при возврате товара надлежащего качества несёт покупатель в предусмотренном законом порядке.</p>
      <p>Адрес магазина: г. Чита, ул. Бутина, д. 44, помещение 1. Перед отправкой уточните актуальные данные для возврата посылки.</p>
    </div></div>`;
}
function renderPrivacy() {
  const s=Shop.seller||{};
  app.innerHTML = `
    <div class="container page-head"><div class="breadcrumbs"><a href="#/" data-link>Главная</a> / Конфиденциальность</div><h1>Обработка персональных данных</h1></div>
    <div class="container section" style="padding-top:16px"><div class="info-block">
      <p><b>Оператор:</b> ${esc(s.name||'Реквизиты продавца будут указаны перед запуском приёма заказов')}.</p>
      ${s.inn?`<p><b>ИНН:</b> ${esc(s.inn)}</p>`:''}
      ${s.ogrn?`<p><b>ОГРН/ОГРНИП:</b> ${esc(s.ogrn)}</p>`:''}
      <p><b>Юридический адрес:</b> ${esc(s.address||'Будет указан до запуска')}.</p>
      <p><b>Контакт:</b> ${esc(s.contact||'+7 914 359-27-67')}.</p>
      <h2>Какие данные используются</h2>
      <p>При регистрации и заказе могут обрабатываться имя, телефон, адрес доставки, состав заказов и данные учётной записи. Данные необходимы для подтверждения заказа, связи с покупателем, доставки, истории покупок и защиты учётных записей.</p>
      <h2>Обращения по данным</h2>
      <p>Для запроса доступа, уточнения или удаления персональных данных обратитесь по указанному контакту. Отдельные сведения о заказах могут храниться в случаях, предусмотренных законодательством.</p>
      <p class="form-hint">По вопросам обработки персональных данных обращайтесь по указанному контакту.</p>
    </div></div>`;
}

// ============================================================
//  СТРАНИЦА: ЛИЧНЫЙ КАБИНЕТ
// ============================================================
async function renderAccount(_m, params) {
  const signedIn=!!State.token&&(Shop.customerAccountsEnabled||Shop.cloudAccountsEnabled);
  const realBuyer=!!State.token&&Shop.customerAccountsEnabled;
  const localSignedIn=!!State.localUser&&!Shop.customerAccountsEnabled&&!Shop.cloudAccountsEnabled;
  const tab=params.get('tab')||(signedIn?'orders':'fav');
  if((!signedIn||!realBuyer)&&!['fav','cart'].includes(tab)){navigate('#/account?tab=fav');return;}
  app.innerHTML = `
    <div class="container page-head">
      <h1>${signedIn||localSignedIn?'Личный кабинет':'Мой профиль'}</h1>
      <p style="color:var(--ink-soft)">${signedIn?esc(State.user?.name||State.user?.username||'Покупатель')+(State.user?.phone?' · '+esc(State.user.phone):' · аккаунт на всех устройствах'):localSignedIn?esc(State.localUser.name)+' · профиль на этом устройстве':'Ваши сохранённые товары на этом устройстве'}</p>
    </div>
    <div class="container section" style="padding-top:16px">
      <div class="account">
        <nav class="account__nav">
          ${realBuyer?`<button data-tab="orders" class="${tab==='orders'?'active':''}">📦 История заказов</button>`:''}
          <button data-tab="fav" class="${tab==='fav'?'active':''}">♥ Понравившиеся (${State.favorites.length})</button>
          <button data-tab="cart" class="${tab==='cart'?'active':''}">🛒 Моя корзина (${State.cart.reduce((n,i)=>n+i.quantity,0)})</button>
          ${realBuyer?`<button data-tab="address" class="${tab==='address'?'active':''}">📍 Адреса доставки</button>`:''}
        </nav>
        <div id="accountBody"></div>
        ${Shop.cloudAccountsEnabled&&signedIn?'<p class="local-profile-hint">Аккаунт подключён к серверу: корзина и избранное доступны после входа с другого телефона.</p>':signedIn?'':`<p class="local-profile-hint">${localSignedIn?'Вы используете локальный профиль.':'Без входа в аккаунт'} корзина и избранное сохраняются только в этом браузере.</p>`}
      </div>
    </div>`;
  $$('.account__nav button').forEach(b => b.addEventListener('click', () => navigate('#/account?tab=' + b.dataset.tab)));
  const body = $('#accountBody');

  if (tab === 'cart') {
    if(State.cart.length){
      const list=State.cart.map(i=>`
        <div class="account-cart-item">
          <img src="${esc(i.image)}" alt="${esc(i.name)}">
          <div><strong>${esc(i.name)}</strong><p>${unitPrice(i)} · ${itemQuantity(i,i.quantity)}</p></div>
          <button class="btn btn--ghost btn--sm" onclick="removeFromCart(${i.id});router()">Удалить</button>
        </div>`).join('');
      body.innerHTML=`<div class="account-cart">${list}</div>
        <div class="cart-total"><span>Сумма корзины</span><b>${money(cartTotal())}</b></div>
        <button class="btn btn--primary" id="openSavedCart">Открыть корзину</button>`;
      $('#openSavedCart').addEventListener('click',openCart);
    }else body.innerHTML='<div class="empty">В корзине пока нет товаров.<br><a href="#/catalog">Открыть каталог</a></div>';
  }
  else if (tab === 'orders' && realBuyer) {
    body.innerHTML = '<div class="spinner">Загрузка заказов…</div>';
    const orders = await api('/auth/orders');
    body.innerHTML = orders.length ? orders.map(o => `
      <div class="order-card">
        <div class="order-card__head">
          <span class="order-card__id">Заказ №${o.id}</span>
          <span class="status-pill status-${esc(o.status.replace(/\s/g,''))}">${esc(o.status)}</span>
        </div>
        <div class="order-card__meta">${formatShopDate(o.created_at)} · ${esc(o.delivery_method)} · ${esc(o.payment_method)}</div>
        <div class="order-card__meta">${o.delivery_address?esc(o.delivery_address):o.delivery_method==='Самовывоз'?'г. Чита, ул. Бутина, 44, помещение 1':''}</div>
        <div class="order-card__items">${o.items.map(i=>`${esc(i.product_name)} × ${i.quantity}`).join('<br>')}</div>
        <div style="text-align:right"><b class="card__price">${money(o.total_price)}</b></div>
      </div>`).join('') : '<div class="empty">У вас пока нет заказов.<br><button class="btn btn--primary" style="margin-top:14px" onclick="navigate(\'#/catalog\')">За покупками</button></div>';
  }
  else if (tab === 'fav') {
    body.innerHTML = '<div class="spinner">Загрузка…</div>';
    const favIDs=new Set(State.favorites);
    const favs=[];
    if(favIDs.size){
      let page=1,totalPages=1;
      do{
        const data=await api('/products?limit=48&page='+page);
        for(const p of data.items||[])if(favIDs.has(p.id))favs.push(p);
        totalPages=data.pages||1;
        page++;
      }while(page<=totalPages && favs.length<favIDs.size && page<=30);
    }
    body.innerHTML = favs.length ? `<div class="products-grid">${favs.map(productCard).join('')}</div>`
      : '<div class="empty">В избранном пусто.<br>Нажимайте ♥ на товарах, чтобы сохранить их здесь.</div>';
  }
  else if (tab === 'address' && realBuyer) {
    const me = await api('/auth/me');
    const addresses = me.addresses || [];
    body.innerHTML = `
      <div class="info-block">
        <h3>Мои адреса</h3>
        <div id="addrList">${addresses.length?addresses.map((a,i)=>`<div class="radio-card" style="justify-content:space-between"><span>${esc(a)}</span><button class="cart-item__remove" onclick="removeAddress(${i})">🗑</button></div>`).join(''):'<p class="empty">Пока нет сохранённых адресов.</p>'}</div>
        <form id="addrForm" style="margin-top:16px">
          <div class="form-row"><label>Новый адрес</label><input name="address" placeholder="Город, улица, дом, квартира, индекс" required></div>
          <button class="btn btn--primary" type="submit">Добавить адрес</button>
        </form>
      </div>`;
    window.removeAddress = async (idx) => {
      const next = addresses.filter((_, i) => i !== idx);
      await api('/auth/addresses', { method: 'PUT', body: { addresses: next } });
      renderAccount(_m, params);
    };
    $('#addrForm').addEventListener('submit', async e => {
      e.preventDefault();
      const val = new FormData(e.target).get('address');
      await api('/auth/addresses', { method: 'PUT', body: { addresses: [...addresses, val] } });
      toast('Адрес добавлен', 'success');
      renderAccount(_m, params);
    });
  }
}

// ============================================================
//  АДМИН: ПАНЕЛЬ РЕДАКТИРОВАНИЯ КАТАЛОГА
// ============================================================
function requireAdmin(onSuccess) {
  openModal(`
    <h2>🔒 Доступ по паролю</h2>
    <p style="color:var(--ink-soft);margin-bottom:18px">Три неверных попытки блокируют вход на 1 минуту, затем на 3, 9 минут и дольше.</p>
    <div class="form-error" id="admErr" hidden></div>
    <form id="admForm">
      <div class="form-row"><input name="password" type="password" placeholder="Пароль" autofocus required></div>
      <button class="btn btn--primary btn--block btn--lg" type="submit">Войти</button>
    </form>`);
  $('#admForm').addEventListener('submit', async e => {
    e.preventDefault();
    const pass = new FormData(e.target).get('password');
    try { await api('/admin/login', { method: 'POST', body: { password: pass } }); onSuccess(); }
    catch (err) {
      const el=$('#admErr'); el.textContent=err.message; el.hidden=false;
      if(err.retryAfterSeconds>0){
        const button=$('#admForm button[type="submit"]');
        button.disabled=true;
        if(State.adminLockTimer)clearInterval(State.adminLockTimer);
        let left=Math.ceil(err.retryAfterSeconds);
        const update=()=>{
          if(!el.isConnected){clearInterval(State.adminLockTimer);State.adminLockTimer=null;return;}
          if(left<=0){
            clearInterval(State.adminLockTimer);State.adminLockTimer=null;
            button.disabled=false;el.textContent='Время блокировки прошло. Можете попробовать снова.';
            return;
          }
          const mm=Math.floor(left/60),ss=String(left%60).padStart(2,'0');
          el.textContent='Вход заблокирован. Повторите через '+mm+':'+ss;
          left--;
        };
        update();State.adminLockTimer=setInterval(update,1000);
      }
    }
  });
}

async function openCatalogAdmin() {
  let currentPage=1, requestNumber=0, searchTimer;
  openModal(`
    <h2>✎ Управление каталогом</h2>
    <div class="admin-toolbar">
      <span class="catalog__count" id="admProductCount">Загрузка…</span>
      <input id="adminSearch" type="search" placeholder="Поиск по каталогу…" aria-label="Поиск товаров">
      <button class="btn btn--primary" id="addProductBtn">+ Добавить товар</button>
      <button class="btn btn--ghost" id="importProductsBtn" type="button">⬆ Импорт каталога</button>
    </div>
    <div style="overflow-x:auto">
      <table class="admin-table">
        <thead><tr><th>Фото</th><th>Название</th><th>Категория</th><th>Цена</th><th>Склад</th><th>Действия</th></tr></thead>
        <tbody id="admProducts"><tr><td colspan="6">Загружаем товары…</td></tr></tbody>
      </table>
    </div>
    <div class="admin-pagination" style="display:flex;align-items:center;justify-content:center;gap:15px;margin-top:16px">
      <button id="admPrev" class="btn btn--ghost btn--sm">Назад</button>
      <span id="admPageLabel"></span>
      <button id="admNext" class="btn btn--ghost btn--sm">Вперёд</button>
    </div>
  `, 'xwide');
  const root=$('#modalContent');
  const load=async()=>{
    const n=++requestNumber, query=root.querySelector('#adminSearch').value.trim();
    const params=new URLSearchParams({page:String(currentPage),limit:'50'});
    if(query)params.set('search',query);
    const tbody=root.querySelector('#admProducts');
    tbody.innerHTML='<tr><td colspan="6">Загружаем…</td></tr>';
    try{
      const result=await api('/admin/products?'+params.toString(),{admin:true});
      if(n!==requestNumber||!root.querySelector('#admProducts'))return;
      root.querySelector('#admProductCount').textContent='Товаров: '+result.total;
      tbody.innerHTML=result.items.length ? result.items.map(p=>`<tr>
        <td><img loading="lazy" decoding="async" width="52" height="52" src="${esc(p.images?.[0]||'')}" alt=""></td>
        <td><b>${esc(p.name)}</b></td>
        <td>${esc(p.category)}</td>
        <td>${money(p.price)}</td>
        <td>${p.stock}</td>
        <td><div class="admin-actions"><button class="btn btn--ghost btn--sm" onclick="editProduct(${p.id})" aria-label="Изменить товар">✎</button><button class="btn btn--danger btn--sm" onclick="deleteProduct(${p.id})" aria-label="Удалить товар">🗑</button></div></td>
      </tr>`).join(''):'<tr><td colspan="6">Товары не найдены.</td></tr>';
      root.querySelector('#admPageLabel').textContent=currentPage+' / '+Math.max(1,result.pages);
      root.querySelector('#admPrev').disabled=currentPage<=1;
      root.querySelector('#admNext').disabled=currentPage>=result.pages;
    }catch(err) {
      if(n===requestNumber)tbody.innerHTML='<tr><td colspan="6">'+esc(err.message)+'</td></tr>';
    }
  };
  root.querySelector('#addProductBtn').addEventListener('click',()=>productForm());
  root.querySelector('#importProductsBtn').addEventListener('click',()=>openBulkImport());
  root.querySelector('#admPrev').addEventListener('click',()=>{currentPage=Math.max(1,currentPage-1);load();});
  root.querySelector('#admNext').addEventListener('click',()=>{currentPage++;load();});
  root.querySelector('#adminSearch').addEventListener('input',()=>{
    clearTimeout(searchTimer);currentPage=1;searchTimer=setTimeout(load,250);
  });
  load();
}


function bulkCatalogKey(name){
  return String(name||'').toLocaleLowerCase('ru').replace(/ё/g,'е')
    .replace(/[^а-яa-z0-9]+/g,'');
}

async function openBulkImport(){
  openModal(`
    <h2>📦 Массовая загрузка товаров</h2>
    <p>Выбери подготовленный JSON-файл каталога. Товары добавляются только в текущую базу магазина. Уже существующие товары не удаляются и не изменяются.</p>
    <div class="form-row">
      <label for="bulkImportFile">Файл каталога (.json)</label>
      <input id="bulkImportFile" type="file" accept=".json,application/json">
    </div>
    <p id="bulkImportInfo" style="color:var(--ink-soft)" aria-live="polite">Выбери файл для предварительной проверки.</p>
    <button id="bulkImportStart" class="btn btn--primary btn--lg" type="button" disabled>Загрузить новые товары</button>
    <div id="bulkImportResults" aria-live="polite" style="white-space:pre-line;margin-top:16px"></div>
    <p class="form-hint">Не закрывай окно до завершения. Если загрузка оборвётся, просто выбери этот же файл и повтори — существующие товары будут пропущены.</p>
  `, 'wide');
  const root=$('#modalContent');
  const fileInput=root.querySelector('#bulkImportFile');
  const start=root.querySelector('#bulkImportStart');
  const info=root.querySelector('#bulkImportInfo');
  const results=root.querySelector('#bulkImportResults');
  let batch=null;
  fileInput.addEventListener('change',async()=>{
    batch=null;start.disabled=true;results.textContent='';
    const file=fileInput.files?.[0];
    if(!file)return;
    try{
      if(file.size>12*1024*1024)throw Error('Файл больше 12 МБ. Уменьши фотографии.');
      const data=JSON.parse(await file.text());
      if(data.format!=='matreshka-bulk-import-v1'||!Array.isArray(data.items)||
        !data.items.length||data.items.length>100)
        throw Error('Неверный формат файла. Нужен каталог «matreshka-bulk-import-v1».');
      const seen=new Set();
      for(const p of data.items){
        if(typeof p.name!=='string'||p.name.length<2||p.name.length>250||
          typeof p.description!=='string'||p.description.length>10000||
          !Number.isSafeInteger(p.number)||
          !Array.isArray(p.images)||p.images.length!==1||
          typeof p.images[0]!=='string'||p.images[0].length>300000||
          !/^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(p.images[0]))
          throw Error('Неверные данные товара №'+(p.number||'?'));
        if(seen.has(p.number))throw Error('Повтор номера '+p.number);
        seen.add(p.number);
        if(p.import===true && !(Number.isFinite(p.price)&&p.price>0))
          throw Error('У товара №'+p.number+' не указана цена.');
      }
      batch=data;
      const ready=data.items.filter(p=>p.import===true);
      const skipped=data.items.filter(p=>p.import!==true);
      info.textContent='Проверено: '+data.items.length+' товаров. Для загрузки: '+
        ready.length+'. Отложено или уже существует: '+skipped.length+'.';
      results.textContent=skipped.map(p=>'Пропуск №'+p.number+': '+(p.skipReason||'не выбран для импорта')).join('\n');
      start.disabled=ready.length===0;
    }catch(err){
      info.textContent='Ошибка файла: '+err.message;
    }
  });
  start.addEventListener('click',async()=>{
    if(!batch||start.disabled)return;
    start.disabled=true;fileInput.disabled=true;
    let created=0,skipped=0;
    try{
      const existing=new Set();
      let page=1;
      while(page<=100){
        const response=await api('/admin/products?page='+page+'&limit=100',{admin:true});
        if(!Array.isArray(response.items))throw Error('Не удалось проверить существующие товары.');
        response.items.forEach(p=>existing.add(bulkCatalogKey(p.name)));
        if(page>=Number(response.pages||1))break;
        page++;
      }
      const planned=batch.items.filter(p=>p.import===true);
      if(!window.confirm('Добавить '+planned.length+
           ' товаров из файла? Дубликаты по названию будут пропущены, существующие товары не изменятся.')){
        results.textContent+='\nИмпорт отменён.';
        return;
      }
      for(const p of planned){
        if(!root.isConnected)throw Error('Окно импорта закрыто.');
        const key=bulkCatalogKey(p.name);
        if(existing.has(key)){
          skipped++;
          results.textContent+='\nПропущен существующий: №'+p.number+' '+p.name;
          continue;
        }
        info.textContent='Сохраняем товар №'+p.number+': '+p.name+
          ' ('+(created+skipped+1)+' из '+planned.length+')';
        const body={
          name:p.name,description:p.description,composition:String(p.composition||''),
          category:String(p.category||'Ткани'),material:String(p.material||''),
          width:String(p.width||''),price:Number(p.price),
          stock:6,isPopular:!!p.isPopular,images:p.images
        };
        await api('/admin/products',{method:'POST',admin:true,body});
        created++;
        existing.add(key);
        results.textContent+='\n✅ №'+p.number+' '+p.name;
      }
      info.textContent='Импорт завершён! Добавлено: '+created+
        ', пропущено существующих: '+skipped+'.';
      catalogFacets=null;
      toast('Импорт: добавлено '+created+' товаров','success');
    }catch(err){
      info.textContent='Загрузка остановлена после '+created+' добавленных товаров.';
      results.textContent+='\n❌ '+(err?.message||'Неизвестная ошибка')+
        '\nМожно повторить с тем же файлом — уже сохранённые товары будут пропущены.';
    }finally{
      if(root.isConnected){start.disabled=false;fileInput.disabled=false;}
    }
  });
}

// Catalogue-only mode: show an actual useful overview instead of an empty menu.
// This intentionally does NOT bypass the administrator's database-backed login.
async function openCatalogReadOnly(){
  let page=1,serial=0;
  openModal(`
    <h2>👁 Просмотр товаров</h2>
    <p style="color:var(--ink-soft)">Редактирование каталога недоступно без подключения к серверу магазина. Обновите страницу и проверьте соединение.</p>
    <div class="admin-toolbar">
      <span class="catalog__count" id="v2ReadOnlyCount">Загрузка товаров…</span>
      <input id="v2ReadOnlySearch" type="search" placeholder="Найти товар…" aria-label="Поиск по товарам">
    </div>
    <div id="v2ReadOnlyContent" aria-live="polite"></div>
    <div class="admin-pagination" style="display:flex;gap:12px;align-items:center;justify-content:center;margin-top:20px">
      <button class="btn btn--ghost btn--sm" id="v2ReadOnlyPrev">← Назад</button>
      <span id="v2ReadOnlyPage">1 / 1</span>
      <button class="btn btn--ghost btn--sm" id="v2ReadOnlyNext">Вперёд →</button>
    </div>
    <div class="info-block" style="margin-top:20px">
      <h3>Как включить редактирование?</h3>
      <p>Нужно подключить <b>новую независимую базу PostgreSQL</b> к проекту matreshka-v2 в Vercel. После подключения появится вход по паролю, а товары можно будет добавлять и изменять. Старый магазин при этом не затрагивается.</p>
    </div>
  `,'xwide');
  const root=$('#modalContent');
  const load=async()=>{
    const n=++serial;
    const q=new URLSearchParams({page:String(page),limit:'24'});
    const search=root.querySelector('#v2ReadOnlySearch')?.value.trim();
    if(search)q.set('search',search);
    try{
      const data=await api('/products?'+q.toString());
      if(n!==serial||!root.querySelector('#v2ReadOnlyContent'))return;
      root.querySelector('#v2ReadOnlyCount').textContent='Товаров: '+data.total;
      root.querySelector('#v2ReadOnlyContent').innerHTML=data.items?.length
        ? '<div class="products-grid">'+data.items.map(productCard).join('')+'</div>'
        : '<p class="empty">Товаров не найдено.</p>';
      root.querySelector('#v2ReadOnlyPage').textContent=page+' / '+Math.max(1,data.pages||1);
      root.querySelector('#v2ReadOnlyPrev').disabled=page<=1;
      root.querySelector('#v2ReadOnlyNext').disabled=page>=(data.pages||1);
    }catch(err){
      if(n===serial&&root.querySelector('#v2ReadOnlyContent'))
        root.querySelector('#v2ReadOnlyContent').textContent='Ошибка загрузки: '+err.message;
    }
  };
  let searchTimer;
  root.querySelector('#v2ReadOnlyPrev').addEventListener('click',()=>{page=Math.max(1,page-1);load();});
  root.querySelector('#v2ReadOnlyNext').addEventListener('click',()=>{page++;load();});
  root.querySelector('#v2ReadOnlySearch').addEventListener('input',()=>{
    clearTimeout(searchTimer);page=1;searchTimer=setTimeout(load,250);
  });
  load();
}

function productForm(product = null) {
  const isEdit = !!product;
  openModal(`
    <h2>${isEdit?'Редактировать товар':'Новый товар'}</h2>
    <div class="form-error" id="pfErr" hidden></div>
    <form id="productForm">
      <div class="form-row"><label>Название*</label><input name="name" value="${esc(product?.name||'')}" required></div>
      <div class="form-row"><label>Описание</label><textarea name="description">${esc(product?.description||'')}</textarea></div>
      <div class="form-row"><label>Состав / материалы</label><input name="composition" value="${esc(product?.composition||'')}"></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <div class="form-row"><label>Категория</label><input name="category" value="${esc(product?.category||'')}" placeholder="Посуда, Текстиль…"></div>
        <div class="form-row"><label>Состав</label><input name="material" value="${esc(product?.material||'')}" placeholder="Хлопок, лён, шёлк…"></div>
        <div class="form-row"><label>Ширина</label><input name="width" value="${esc(product?.width||'')}" placeholder="напр. 20 см"></div>
        <div class="form-row"><label>Цена, ₽*</label><input name="price" type="number" step="1" value="${product?.price||''}" required></div>
        <div class="form-row"><label>Количество на складе</label><input name="stock" type="number" value="${product?.stock??0}"></div>
      </div>
      <div class="checkbox-row"><input type="checkbox" name="isPopular" id="pfPop" ${product?.isPopular?'checked':''}><label for="pfPop" style="margin:0">⭐ Показывать в популярных</label></div>
      <div class="form-row">
        <label>Фото товара</label>
        <input type="file" id="pfImage" accept="image/*" ${isEdit?'':''}>
        <div class="form-hint">Загрузите изображение (JPG/PNG). ${isEdit?'Оставьте пустым, чтобы сохранить текущее.':''}</div>
        <div id="pfPreview" style="margin-top:10px">${product?.images?.[0]?`<img src="${esc(product.images[0])}" style="width:90px;height:90px;object-fit:cover;border-radius:10px">`:''}</div>
      </div>
      <button class="btn btn--primary btn--block btn--lg" type="submit">${isEdit?'Сохранить':'Добавить товар'}</button>
    </form>`);

  let imageData = product?.images?.[0] || null;
  let imagePending = false;
  $('#pfImage').addEventListener('change', e => {
    const file = e.target.files[0];
    if (!file) return;
    if(file.size>10*1024*1024){
      toast('Фото больше 10 МБ. Выберите другое изображение.','error');
      e.target.value='';
      return;
    }
    imagePending=true;
    const saveButton=$('#productForm button[type="submit"]');
    if(saveButton)saveButton.disabled=true;
    const finish=(result,reason='')=>{
      imagePending=false;
      if(saveButton)saveButton.disabled=false;
      if(!result){
        imageData=null;
        $('#pfPreview').textContent=reason||'Не удалось подготовить фото. Выберите изображение JPG/PNG.';
        toast(reason||'Не удалось обработать фото','error');
        return;
      }
      imageData=result;
      $('#pfPreview').innerHTML = `<img src="${imageData}" style="width:90px;height:90px;object-fit:cover;border-radius:10px">`;
    };
    const reader=new FileReader();
    reader.onerror=()=>finish(null,'Не удалось прочитать фото.');
    reader.onload=()=>{
      const original=String(reader.result||'');
      const img=new Image();
      img.onerror=()=>finish(null,'Не удалось открыть фото. Выберите изображение JPEG или PNG.');
      img.onload=()=>{
        try{
          // DADA gateway may reject large JSON request bodies even when Express
          // accepts them. Always send a compact JPEG rather than the original
          // iPhone photo (often 1–7 MB after base64 encoding).
          const targetBytes=145*1024;
          const longSide=Math.max(img.naturalWidth,img.naturalHeight);
          let best='';
          for(const [maxSide,quality] of [[1200,0.73],[1000,0.68],[850,0.62],[700,0.58],[560,0.52],[420,0.45]]){
            const scale=Math.min(1,maxSide/longSide);
            const canvas=document.createElement('canvas');
            canvas.width=Math.max(1,Math.round(img.naturalWidth*scale));
            canvas.height=Math.max(1,Math.round(img.naturalHeight*scale));
            const ctx=canvas.getContext('2d');
            if(!ctx)continue;
            ctx.fillStyle='#ffffff';
            ctx.fillRect(0,0,canvas.width,canvas.height);
            ctx.drawImage(img,0,0,canvas.width,canvas.height);
            const result=canvas.toDataURL('image/jpeg',quality);
            if(!result.startsWith('data:image/jpeg;base64,'))continue;
            if(!best||result.length<best.length)best=result;
            const actualBytes=Math.ceil((result.length-result.indexOf(',')-1)*3/4);
            if(actualBytes<=targetBytes){
              finish(result);
              return;
            }
          }
          if(best&&Math.ceil((best.length-best.indexOf(',')-1)*3/4)<=210*1024)
            finish(best);
          else finish(null,'Фото не удалось уменьшить до безопасного размера. Выберите другое изображение.');
        }catch{
          finish(null,'Ошибка при уменьшении фотографии. Попробуйте другую фотографию.');
        }
      };
      img.src=original;
    };
    reader.readAsDataURL(file);
  });

  $('#productForm').addEventListener('submit', async e => {
    e.preventDefault();
    const form=e.currentTarget;
    const button=form.querySelector('button[type="submit"]');
    if(button.disabled)return;
    if(imagePending){toast('Подождите, фотография обрабатывается','error');return;}
    const previousLabel=button.textContent;
    button.disabled=true;
    button.textContent=isEdit?'Сохраняем изменения…':'Добавляем товар…';
    const errBox=$('#pfErr');
    if(errBox){errBox.hidden=true;errBox.textContent='';}
    try {
      const f = new FormData(form);
      const body = {
        name: f.get('name'), description: f.get('description'), composition: f.get('composition'),
        category: f.get('category'), material: f.get('material'), width: f.get('width'),
        price: f.get('price'), stock: f.get('stock'),
        isPopular: $('#pfPop').checked,
        images: imageData ? [imageData] : (product?.images || [])
      };
      if (isEdit) await api('/admin/products/' + product.id, { method: 'PUT', admin: true, body });
      else await api('/admin/products', { method: 'POST', admin: true, body });
      toast(isEdit ? 'Товар обновлён' : 'Товар добавлен', 'success');
      catalogFacets = null;
      openCatalogAdmin();
    } catch (err) {
      const message=err?.message||'Не удалось сохранить товар. Попробуйте ещё раз.';
      if(errBox){errBox.textContent=message;errBox.hidden=false;}
      toast('Не удалось сохранить товар: '+message,'error');
      // Previously the error was only at the top of a long scrolling form
      // and was invisible to the administrator who pressed the bottom button.
      if(errBox)errBox.scrollIntoView({behavior:'smooth',block:'center'});
    } finally {
      if(button.isConnected){
        button.disabled=false;
        button.textContent=previousLabel;
      }
    }
  });
}

window.editProduct = async (id) => {
  try{
    const data = await api('/products/' + id);
    if(data.product) productForm(data.product);
  }catch(err){toast(err.message,'error');}
};
window.deleteProduct = async (id) => {
  if (!confirm('Снять товар №' + id + ' с продажи? Действие сохранит историю заказов.')) return;
  await api('/admin/products/' + id, { method: 'DELETE', admin: true });
  toast('Товар удалён');
  catalogFacets = null;
  openCatalogAdmin();
};

// ============================================================
//  АДМИН: ПАНЕЛЬ МОДЕРАЦИИ ЗАКАЗОВ (пароль 7316, polling 10с)
// ============================================================
const STATUSES = ['Новый', 'В обработке', 'Готов к выдаче', 'Отправлен', 'Выполнен', 'Отменён'];
let lastOrderCount = 0;

async function openModeration() {
  openModal(`
    <h2><span class="live-dot"></span> Панель модерации заказов</h2>
    <p style="color:var(--ink-soft);margin-bottom:16px">Обновляется автоматически каждые 10 секунд.</p>
    <div id="ordersWrap"><div class="spinner">Загрузка заказов…</div></div>
  `, 'wide');
  lastOrderCount = 0;
  await loadOrders(true);
  State.moderationTimer = setInterval(() => loadOrders(false), 10000);
}

async function loadOrders(first) {
  let orders;
  try { orders = await api('/admin/orders', { admin: true }); }
  catch { return; }
  const wrap = $('#ordersWrap');
  if (!wrap) { if (State.moderationTimer) clearInterval(State.moderationTimer); return; }

  // Уведомление о новых заказах
  if (!first && orders.length > lastOrderCount) {
    toast('🔔 Новый заказ! Всего: ' + orders.length, 'success');
  }
  lastOrderCount = orders.length;

  if (orders.length === 0) { wrap.innerHTML = '<div class="empty">Пока нет заказов.</div>'; return; }
  wrap.innerHTML = orders.map(o => `
    <div class="order-card ${o.status==='Новый'?'is-new':''}">
      <div class="order-card__head">
        <span class="order-card__id">Заказ №${o.id}</span>
        <div style="display:flex;gap:8px;align-items:center">
          <select class="status-select" ${o.payment_method==='Онлайн'&&o.payment_status==='Ожидает оплаты'?'disabled':''} onchange="changeOrderStatus(${o.id}, this.value)">
            ${STATUSES.map(s=>`<option ${s===o.status?'selected':''}>${s}</option>`).join('')}
          </select>
          <span class="status-pill">В истории</span>
        </div>
      </div>
      <div class="order-card__meta">
        👤 <b>${esc(o.customer_name)}</b> · 📞 <a href="tel:${esc(o.customer_phone)}">${esc(o.customer_phone)}</a><br>
        🚚 ${esc(o.delivery_method)}${o.delivery_address?' — '+esc(o.delivery_address):''}<br>
        💳 ${esc(o.payment_method)} · <label>Оплата: <select class="status-select" ${o.payment_method==='Онлайн'?'disabled':''} aria-label="Статус оплаты заказа №${o.id}" onchange="changePaymentStatus(${o.id},this.value)">
          ${['Ожидает оплаты','Оплачен','Возврат'].map(x=>`<option value="${x}" ${x===o.payment_status?'selected':''}>${x}</option>`).join('')}
        </select></label><br>
        ${o.payment_method==='Онлайн'?'<small>Номер в банке: mtr-'+esc(o.id)+(o.online_registration_state==='review'?' · требуется проверка операции':'')+'</small><br>':''}
        🕒 ${formatShopDate(o.created_at)}
        ${o.comment?`<br>💬 <i>${esc(o.comment)}</i>`:''}
      </div>
      <div class="order-card__items">${o.items.map(i=>`• ${esc(i.product_name)} — ${i.quantity} × ${money(i.product_price)}`).join('<br>')}</div>
      <div style="text-align:right"><b class="card__price">${money(o.total_price)}</b></div>
    </div>`).join('');
}

window.changeOrderStatus = async (id, status) => {
  try { await api('/admin/orders/' + id + '/status', { method: 'PUT', admin: true, body: { status } });
    toast('Статус заказа №' + id + ' → ' + status, 'success'); loadOrders(true); }
  catch (err) { toast(err.message, 'error'); }
};

window.changePaymentStatus=async(id,status)=>{
  try {
    await api('/admin/orders/'+id+'/payment',{method:'PUT',admin:true,body:{status}});
    toast('Статус оплаты обновлён','success');loadOrders(true);
  } catch(err) {toast(err.message,'error');loadOrders(true);}
};

// Удаление заказов отключено — история продаж должна сохраняться.
async function openReviewModeration() {
  const list=await api('/admin/reviews',{admin:true});
  openModal('<h2>Отзывы на проверке</h2><div id="reviewModeration"></div>','wide');
  $('#reviewModeration').innerHTML=list.length?list.map(r=>
    '<div class="order-card"><b>'+esc(r.product_name)+'</b> · '+'★'.repeat(r.rating)+
    '<p>'+esc(r.text)+'</p><small>'+esc(r.author_name)+'</small>'+
    '<div class="admin-actions" style="margin-top:12px">'+
    '<button class="btn btn--primary btn--sm" onclick="resolveReview('+r.id+',true)">Опубликовать</button>'+
    '<button class="btn btn--danger btn--sm" onclick="resolveReview('+r.id+',false)">Отклонить</button>'+
    '</div></div>').join(''):'<p class="empty">Новых отзывов нет.</p>';
}
window.resolveReview=async(id,approved)=>{
  try {
    await api('/admin/reviews/'+id,{method:'PUT',admin:true,body:{approved}});
    toast(approved?'Отзыв опубликован':'Отзыв отклонён','success');
    openReviewModeration();
  }catch(err){toast(err.message,'error');}
};
async function openRequests() {
  const items=await api('/admin/requests',{admin:true});
  openModal('<h2>Обращения покупателей и оптовиков</h2><div id="shopRequests"></div>','wide');
  $('#shopRequests').innerHTML=items.length?items.map(i=>
    '<div class="order-card"><div class="order-card__head"><b>'+esc(i.type)+'</b><span>'+
    new Date(i.created_at).toLocaleString('ru-RU')+'</span></div><p>'+
    esc(i.company)+' '+esc(i.name)+' '+esc(i.phone)+' '+esc(i.email)+'</p><p>'+
    esc(i.message)+'</p></div>').join(''):'<p class="empty">Обращений пока нет.</p>';
}

// ============================================================
//  ПОИСК С АВТОДОПОЛНЕНИЕМ
// ============================================================
let searchTimer = null;
$('#searchInput').addEventListener('input', e => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  const box = $('#searchSuggest');
  if (!q) { box.innerHTML = ''; return; }
  searchTimer = setTimeout(async () => {
    try {
      const items = await api('/products/suggest?q=' + encodeURIComponent(q));
      box.innerHTML = items.length ? items.map(i => `<a href="#/product/${esc(i.slug)}">${esc(i.name)}</a>`).join('')
        : '<a style="color:var(--ink-soft);cursor:default">Ничего не найдено</a>';
    } catch {}
  }, 200);
});
$('#searchInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') { const term=e.target.value.trim(); navigate('#/catalog'+(term?'?search='+encodeURIComponent(term):'')); $('#searchSuggest').innerHTML = ''; e.target.blur(); }
});
document.addEventListener('click', e => {
  if (!e.target.closest('.search')) $('#searchSuggest').innerHTML = '';
  if (!e.target.closest('.dots-menu')) $('#dotsDropdown').hidden = true;
});

// ============================================================
//  ПРИВЯЗКА СОБЫТИЙ ШАПКИ
// ============================================================
$('#loginBtn').addEventListener('click', () => authModal('login'));
$('#registerBtn').addEventListener('click', () => authModal('register'));
$('#logoutBtn').addEventListener('click', logout);
$('#accountBtn').addEventListener('click', () => navigate('#/account'));
$('#favBtn').addEventListener('click', () => navigate('#/account?tab=fav'));
$('#cartBtn').addEventListener('click', openCart);
$('#cartClose').addEventListener('click', closeCart);
$('#cartOverlay').addEventListener('click', closeCart);

$('#dotsBtn').addEventListener('click', e => { e.stopPropagation(); $('#dotsDropdown').hidden = !$('#dotsDropdown').hidden; });
$('#menuEditCatalog').addEventListener('click', () => { $('#dotsDropdown').hidden = true; if(Shop.databaseReady&&Shop.adminConfigured) requireAdmin(openCatalogAdmin); else openCatalogReadOnly(); });
$('#menuModeration')?.addEventListener('click', () => { $('#dotsDropdown').hidden = true; requireAdmin(openModeration); });
$('#menuReviews')?.addEventListener('click', () => { $('#dotsDropdown').hidden = true; requireAdmin(openReviewModeration); });
$('#menuRequests')?.addEventListener('click', () => { $('#dotsDropdown').hidden = true; requireAdmin(openRequests); });

// Мобильное меню (бургер)
$('#burgerBtn').addEventListener('click', () => {
  const nav = document.createElement('div');
  nav.className = 'mobile-nav';
  nav.innerHTML = `
    <button class="icon-btn mobile-nav__close">✕</button>
    <a href="#/catalog">Каталог</a><a href="#/about">О нас</a><a href="#/blog">Блог</a>
    <a href="#/sale">Акции</a><a href="#/b2b">Оптовикам</a><a href="#/contacts">Контакты</a>`;
  document.body.appendChild(nav);
  nav.querySelector('.mobile-nav__close').addEventListener('click', () => nav.remove());
  nav.querySelectorAll('a').forEach(a => a.addEventListener('click', () => nav.remove()));
});

// Обработка кликов по ссылкам data-link (плавно)
document.addEventListener('click', e => {
  const link = e.target.closest('a[data-link]');
  if (link && link.getAttribute('href')?.startsWith('#')) {
    // хэш-роутер сработает сам
  }
});

async function initializeShop(){
  try{
    const cfg=await api('/config');
    Shop.databaseReady=!!cfg.databaseReady;
    Shop.acceptingOrders=!!cfg.acceptingOrders;
    Shop.paymentsOnline=!!cfg.paymentsOnline;
    Shop.adminConfigured=!!cfg.adminConfigured;
    Shop.customerAccountsEnabled=!!cfg.customerAccountsEnabled;
    Shop.cloudAccountsEnabled=!!cfg.cloudAccountsEnabled;
    Shop.cloudAccountApiBase=String(cfg.cloudAccountApiBase||'');
    Shop.seller=cfg.seller||null;
    // Show only legal details supplied by the merchant settings.
    const legalFooter=$('#sellerLegal');
    if(legalFooter){
      legalFooter.hidden=!Shop.seller;
      if(Shop.seller){
        const seller=Shop.seller;
        legalFooter.textContent=[
          seller.name,seller.inn?'ИНН '+seller.inn:'',
          seller.ogrn?'ОГРН/ОГРНИП '+seller.ogrn:''
        ].filter(Boolean).join(' · ');
      }
    }
    document.body.classList.add('shop-theme');
    const adminReady=Shop.databaseReady&&Shop.adminConfigured;
    $('#menuEditCatalog').hidden=false;
    $('#menuEditCatalog').textContent=adminReady?'✎ Редактировать каталог':'👁 Просмотр товаров';
    $('#menuModeration').hidden=!adminReady;
    $('#menuRequests').hidden=!adminReady;
    $('#menuReviews').hidden=!adminReady;
    if(Shop.cloudAccountsEnabled){
      if(State.localUser)exitLocalProfile();
      if(State.token==='cloud'){
        try{
          const me=await api('/cloud-auth/me');
          await activateCloudProfile(me,false);
        }catch(e){
          State.token=null;State.user=null;
          localStorage.removeItem('mtr_token');localStorage.removeItem('mtr_user');
          State.cart=storedJSON('mtr_cart',[]);
          State.favorites=storedJSON('mtr_fav',[]);
          updateCartBadge();updateFavBadge();
        }
      }else if(State.token){
        State.token=null;State.user=null;
        localStorage.removeItem('mtr_token');localStorage.removeItem('mtr_user');
      }
      renderAuthUI();
      return;
    }
    if(!Shop.customerAccountsEnabled&&State.token){
      State.token=null;State.user=null;
      localStorage.removeItem('mtr_token');localStorage.removeItem('mtr_user');
    }
    if(Shop.customerAccountsEnabled&&State.localUser){
      exitLocalProfile();
    }
    renderAuthUI();
    if(Shop.customerAccountsEnabled&&State.token){
      try{
        const me=await api('/auth/me');
        await activateNativeProfile(me,false);
      }
      catch{State.token=null;State.user=null;localStorage.removeItem('mtr_token');localStorage.removeItem('mtr_user');}
      renderAuthUI();
    }
  }catch(err){
    console.warn('Магазин ещё не настроен:',err.message);
    document.body.classList.add('shop-theme');
  }
}

// ============================================================
//  ИНИЦИАЛИЗАЦИЯ
// ============================================================
renderAuthUI();
updateCartBadge();
updateFavBadge();
(async()=>{
  await initializeShop();
  if(window.location.pathname==='/payment/return'){
    const ref=new URLSearchParams(window.location.search).get('ref')||'';
    history.replaceState(null,'','/#/payment-result?ref='+encodeURIComponent(ref));
  }else if(!window.location.hash){
    history.replaceState(null,'','/#/');
  }
  router();
})();

// Проверяем валидность токена при загрузке
// Session is verified by initializeShop after the database is ready.

