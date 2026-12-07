import express from 'express';
import dotenv from 'dotenv';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA = path.join(__dirname, 'data');
const DB_URL = process.env.DATABASE_URL || '';
const pool = DB_URL ? new pg.Pool({ connectionString: DB_URL, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000, ssl: DB_URL.includes('localhost') ? false : { rejectUnauthorized: false } }) : null;
const dbReady = pool ? pool.query('CREATE TABLE IF NOT EXISTS way_cafe_kv (key TEXT PRIMARY KEY, value JSONB NOT NULL)').catch(err => { console.error('Database init failed:', err.message); throw err; }) : Promise.resolve();
const FILES = {
  menu: path.join(DATA, 'menu.json'),
  orders: path.join(DATA, 'orders.json'),
  customers: path.join(DATA, 'customers.json'),
  discounts: path.join(DATA, 'discounts.json'),
  tables: path.join(DATA, 'tables.json'),
  audit: path.join(DATA, 'audit.json')
};
const sessions = new Map();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const streams = new Set();
const loginAttempts = new Map();
let writeQueue = Promise.resolve();

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
app.use(express.json({ limit: '100kb' }));
app.use((req, res, next) => {
  req.cookies = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) req.cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  if (req.path.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.get('origin');
    if (origin) {
      try {
        if (new URL(origin).host !== req.get('host')) return res.status(403).json({ ok: false, error: 'درخواست از مبدأ غیرمجاز رد شد.' });
      } catch { return res.status(403).json({ ok: false, error: 'مبدأ درخواست معتبر نیست.' }); }
    }
  }
  next();
});
app.get('/style.css', (_req, res) => res.sendFile(path.join(__dirname, 'style.css')));
app.get('/app.js', (_req, res) => res.sendFile(path.join(__dirname, 'app.js')));
app.get('/manifest.webmanifest', (_req, res) => res.sendFile(path.join(__dirname, 'manifest.webmanifest')));
app.use('/icons', express.static(path.join(__dirname, 'icons'), { maxAge: '1h' }));
function dataKey(file) { return path.basename(file, path.extname(file)); }
async function readJson(file, fallback) {
  if (pool) {
    await dbReady;
    const { rows } = await pool.query('SELECT value FROM way_cafe_kv WHERE key=$1', [dataKey(file)]);
    return rows[0]?.value ?? fallback;
  }
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return fallback; throw err; }
}
async function writeJsonNow(file, data) {
  if (pool) {
    await dbReady;
    await pool.query('INSERT INTO way_cafe_kv(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value', [dataKey(file), JSON.stringify(data)]);
    return;
  }
  await fs.mkdir(DATA, { recursive: true });
  const temp = `${file}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  await fs.writeFile(temp, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(temp, file);
}
async function mutateJson(file, fallback, mutator) {
  let result;
  const task = async () => {
    const current = await readJson(file, fallback);
    result = await mutator(current);
    await writeJsonNow(file, current);
  };
  writeQueue = writeQueue.then(task, task);
  await writeQueue;
  return result;
}
async function mutateFiles(specs, mutator) {
  let result;
  const task = async () => {
    const data = {};
    for (const [key, { file, fallback }] of Object.entries(specs)) data[key] = await readJson(file, fallback);
    result = await mutator(data);
    for (const [key, { file }] of Object.entries(specs)) await writeJsonNow(file, data[key]);
  };
  writeQueue = writeQueue.then(task, task);
  await writeQueue;
  return result;
}
const getMenu = () => readJson(FILES.menu, []);
const getOrders = () => readJson(FILES.orders, []);
const getCustomers = () => readJson(FILES.customers, []);
const getDiscounts = () => readJson(FILES.discounts, []);
const validRole = role => ['customer', 'cashier', 'admin'].includes(role);
const rolePins = { customer: process.env.CUSTOMER_PIN || '1111', cashier: process.env.CASHIER_PIN || '2222', admin: process.env.ADMIN_PIN || '3333' };
if (process.env.NODE_ENV === 'production' && Object.values(rolePins).some(pin => ['1111', '2222', '3333'].includes(pin))) throw new Error('برای اجرای production باید هر سه رمز CUSTOMER_PIN، CASHIER_PIN و ADMIN_PIN در فایل .env تغییر کنند.');
function fail(res, status, error) { return res.status(status).json({ ok: false, error }); }
function auth(req, res, next) { const sid = req.cookies.way_sid; const session = sid && sessions.get(sid); if (!session) return fail(res, 401, 'نشست شما معتبر نیست؛ دوباره وارد شوید.'); if (session.expiresAt <= Date.now()) { sessions.delete(sid); return fail(res, 401, 'نشست شما منقضی شده است؛ دوباره وارد شوید.'); } req.user = session; next(); }
function requireRole(...roles) { return (req, res, next) => roles.includes(req.user.role) ? next() : fail(res, 403, 'اجازه دسترسی به این بخش را ندارید.'); }
function emit(event, data) { const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const res of streams) { try { res.write(payload); } catch { streams.delete(res); } } }
function cleanText(value, max = 300) { return String(value ?? '').trim().slice(0, max); }
function validPrice(value) { return value === null || (Number.isSafeInteger(Number(value)) && Number(value) >= 0); }
function validCost(value) { return value === null || (Number.isSafeInteger(Number(value)) && Number(value) >= 0); }
function customerKey(name, phone) { return cleanText(phone, 20) || cleanText(name, 80).toLocaleLowerCase('fa'); }
function ensureCustomer(list, name, phone) { const key = customerKey(name, phone); let c = list.find(x => x.key === key); if (!c) { c = { key, name: cleanText(name, 80), phone: cleanText(phone, 20), points: 0, orders: 0, totalSpent: 0, createdAt: new Date().toISOString() }; list.push(c); } return c; }
function normalizeCode(value) { return cleanText(value, 30).toUpperCase().replace(/\s+/g, ''); }
function calculateDiscount(code, subtotal, discounts) {
  const c = normalizeCode(code);
  if (!c) return { discount: 0, code: '' };
  const d = discounts.find(x => normalizeCode(x.code) === c && x.active !== false);
  if (!d) throw new Error('کد تخفیف معتبر نیست.');
  if (d.expiresAt && Date.parse(d.expiresAt) < Date.now()) throw new Error('کد تخفیف منقضی شده است.');
  if (Number(d.minOrder || 0) > subtotal) throw new Error(`حداقل مبلغ سفارش برای این کد ${Number(d.minOrder).toLocaleString('fa-IR')} تومان است.`);
  if (Number(d.maxUses || 0) > 0 && Number(d.used || 0) >= Number(d.maxUses)) throw new Error('ظرفیت استفاده از این کد تخفیف تکمیل شده است.');
  let amount = d.type === 'percent' ? Math.floor(subtotal * Math.min(100, Math.max(0, Number(d.value || 0))) / 100) : Math.min(subtotal, Math.max(0, Number(d.value || 0)));
  return { discount: amount, code: c, discountLabel: d.type === 'percent' ? `${d.value}%` : `${Number(d.value).toLocaleString('fa-IR')} تومان` };
}
function applyLoyalty(customer, order) { if (order.loyaltyApplied) return 0; const earned = Math.max(0, Math.floor(order.total / 10000)); customer.points += earned; customer.orders += 1; customer.totalSpent += order.total; order.loyaltyApplied = true; order.pointsEarned = earned; return earned; }
function loyaltyTier(points) { const p=Number(points||0); if(p>=1000)return {key:'diamond',name:'Diamond',next:null}; if(p>=500)return {key:'gold',name:'Gold',next:1000}; if(p>=200)return {key:'silver',name:'Silver',next:500}; return {key:'bronze',name:'Bronze',next:200}; }
async function audit(actor, action, details={}) { return mutateJson(FILES.audit, [], all => { all.unshift({id:crypto.randomBytes(8).toString('hex'),at:new Date().toISOString(),actor:cleanText(actor,80),action:cleanText(action,80),details}); if(all.length>1000) all.length=1000; return all[0]; }); }
function csvCell(value) { const s=String(value ?? ''); return s.includes(',') || s.includes('\n') || s.includes('\"') ? `"${s.replaceAll('\"','\"\"')}"` : s; }

app.get('/api/health', async (_req, res) => { try { await fs.access(DATA); res.json({ ok:true, service:'WAY Café', version:'6.1.0', aiConnected:Boolean(process.env.AI_API_URL && process.env.AI_API_KEY), persistence: pool ? 'postgresql' : 'json-atomic', time:new Date().toISOString() }); } catch { res.status(503).json({ok:false,error:'ذخیره‌سازی در دسترس نیست.'}); } });
app.get('/api/customer/me', auth, requireRole('customer'), async (req, res, next) => { try { const customers = await getCustomers(); const c = customers.find(x => x.key === customerKey(req.user.name, req.user.phone)) || { points: 0, orders: 0, totalSpent: 0 }; res.json({ ok: true, customer: { name: req.user.name, phone: req.user.phone, points: c.points || 0, orders: c.orders || 0, totalSpent: c.totalSpent || 0 } }); } catch (err) { next(err); } });
app.get('/api/customer/loyalty', auth, requireRole('customer'), async (req,res,next)=>{try{const c=(await getCustomers()).find(x=>x.key===customerKey(req.user.name,req.user.phone))||{points:0,orders:0,totalSpent:0};res.json({ok:true,points:Number(c.points||0),orders:Number(c.orders||0),totalSpent:Number(c.totalSpent||0),tier:loyaltyTier(c.points)});}catch(err){next(err);}});
app.get('/api/customer/orders', auth, requireRole('customer'), async (req, res, next) => { try { const phone = cleanText(req.user.phone, 20); const name = cleanText(req.user.name, 80); const orders = (await getOrders()).filter(o => (phone && o.customerPhone === phone) || (!phone && o.customer === name)).slice(0, 20); res.json({ ok: true, orders }); } catch (err) { next(err); } });
app.post('/api/login', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown', now = Date.now();
  const attempts = loginAttempts.get(ip) || { count: 0, until: now + 10 * 60 * 1000 };
  if (now > attempts.until) { attempts.count = 0; attempts.until = now + 10 * 60 * 1000; }
  if (attempts.count >= 10) return fail(res, 429, 'تعداد تلاش‌های ورود زیاد است. ده دقیقه دیگر دوباره امتحان کنید.');
  const { role, pin, name, phone } = req.body || {};
  const supplied = Buffer.from(String(pin || '')), expected = Buffer.from(String(rolePins[role] || 'invalid-pin'));
  const matches = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  if (!validRole(role) || !matches) { attempts.count += 1; loginAttempts.set(ip, attempts); return fail(res, 401, 'نقش یا رمز ورود صحیح نیست.'); }
  loginAttempts.delete(ip);
  const sid = crypto.randomBytes(32).toString('hex');
  const user = { role, name: cleanText(name || (role === 'customer' ? 'مشتری WAY' : role === 'cashier' ? 'صندوق‌دار' : 'مدیر کافه'), 50), phone: cleanText(phone, 20) };
  user.expiresAt = Date.now() + SESSION_TTL_MS;
  sessions.set(sid, user);
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `way_sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${secure}`);
  res.json({ ok: true, user });
});
app.post('/api/logout', (req, res) => { if (req.cookies.way_sid) sessions.delete(req.cookies.way_sid); res.setHeader('Set-Cookie', 'way_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/api/me', auth, (req, res) => res.json({ ok: true, user: req.user }));
app.get('/api/menu', async (_req, res, next) => { try { res.json({ ok: true, items: (await getMenu()).filter(item => item.available !== false && (item.stock == null || item.stock > 0)) }); } catch (err) { next(err); } });
app.get('/api/events', auth, requireRole('cashier', 'admin'), (req, res) => { res.setHeader('Content-Type', 'text/event-stream; charset=utf-8'); res.setHeader('Cache-Control', 'no-cache, no-transform'); res.setHeader('Connection', 'keep-alive'); res.flushHeaders?.(); res.write('event: ready\ndata: {}\n\n'); streams.add(res); const heartbeat = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch { clearInterval(heartbeat); streams.delete(res); } }, 25000); req.on('close', () => { clearInterval(heartbeat); streams.delete(res); }); });

app.post('/api/recommend', async (req, res, next) => {
  try {
    const b = req.body || {}, all = (await getMenu()).filter(p => p.available !== false && (p.stock == null || p.stock > 0));
    const query = cleanText(b.query, 120).toLocaleLowerCase('fa');
    const excluded = Array.isArray(b.exclude) ? b.exclude.map(x => cleanText(x, 40).toLocaleLowerCase('fa')) : [];
    const budget = Number.isFinite(Number(b.budget)) && Number(b.budget) > 0 ? Number(b.budget) : null;
    const list = all.filter(p => (!b.section || b.section === 'all' || p.section === b.section) && (!b.temperature || b.temperature === 'any' || p.temperature === b.temperature) && (!b.caffeine || b.caffeine === 'any' || (b.caffeine === 'no' ? !p.caffeine : !!p.caffeine)) && (!b.sweetness || b.sweetness === 'any' || p.sweetness === b.sweetness) && (!query || `${p.name} ${p.description || ''} ${(p.ingredients || []).join(' ')}`.toLocaleLowerCase('fa').includes(query)) && !excluded.some(word => [...(p.ingredients || []), ...(p.allergens || [])].some(i => String(i).toLocaleLowerCase('fa').includes(word))));
    const mood = cleanText(b.mood, 30);
    const ranked = list.map(p => ({ ...p, score: (mood && p.moods?.includes(mood) ? 6 : 0) + (b.temperature && b.temperature !== 'any' && p.temperature === b.temperature ? 2 : 0) + (budget && p.price && p.price <= budget ? 2 : 0) })).filter(p => !budget || !p.price || p.price <= budget).sort((a, z) => z.score - a.score).slice(0, 4);
    res.json({ ok: true, engine: 'menu-rules-v3', aiConnected: false, items: ranked, message: 'پیشنهادها بر اساس منوی فعلی، موجودی و ترجیحات شما مرتب شده‌اند.' });
  } catch (err) { next(err); }
});

app.post('/api/ai/chat', auth, requireRole('customer'), async (req, res, next) => {
  try {
    const message = cleanText(req.body?.message, 500);
    if (!message) return fail(res, 400, 'پیام خالی است.');
    const menu = (await getMenu()).filter(p => p.available !== false && (p.stock == null || p.stock > 0)).map(p => ({ id: p.id, name: p.name, description: p.description, price: p.price, section: p.section, ingredients: p.ingredients, caffeine: p.caffeine, temperature: p.temperature, sweetness: p.sweetness }));
    const lower = message.toLocaleLowerCase('fa');
    let section = 'all', temperature = 'any', caffeine = 'any', sweetness = 'any';
    if (/غذا|پاستا|ساندویچ|سالاد|صبحانه|اوتمیل/.test(lower) && !/نوشیدنی/.test(lower)) section = 'food';
    else if (/نوشیدنی|قهوه|چای|کافئین|اسموتی|شیک/.test(lower)) section = 'drinks';
    if (/خنک|سرد|یخ/.test(lower)) temperature = 'cold';
    else if (/گرم/.test(lower)) temperature = 'hot';
    if (/بدون کافئین|بی کافئین|کم کافئین/.test(lower)) caffeine = 'no';
    else if (/کافئین دار|قهوه/.test(lower)) caffeine = 'yes';
    if (/کم شیرین|بدون شکر|کم شکر/.test(lower)) sweetness = 'low';
    else if (/خیلی شیرین|شیرین|شکلات/.test(lower)) sweetness = 'high';
    const mood = /خسته|بی حال/.test(lower) ? 'tired' : /تمرکز/.test(lower) ? 'focus' : /آرامش|استرس/.test(lower) ? 'calm' : /شیرینی|شکلات/.test(lower) ? 'sweet' : /تازه|شاداب|خنک/.test(lower) ? 'fresh' : '';
    const ranked = menu.filter(p => p.available !== false && (p.stock == null || p.stock > 0))
      .filter(p => (section === 'all' || p.section === section) && (temperature === 'any' || p.temperature === temperature) &&
        (caffeine === 'any' || (caffeine === 'no' ? !p.caffeine : !!p.caffeine)) &&
        (sweetness === 'any' || p.sweetness === sweetness))
      .map(p => ({ ...p, score: (mood && p.moods?.includes(mood) ? 6 : 0) + (temperature !== 'any' && p.temperature === temperature ? 2 : 0) + (sweetness !== 'any' && p.sweetness === sweetness ? 2 : 0) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);

    if (process.env.AI_API_URL && process.env.AI_API_KEY) {
      const response = await fetch(process.env.AI_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.AI_API_KEY}` },
        body: JSON.stringify({
          model: process.env.AI_MODEL || 'gpt-4o-mini',
          messages: [
            { role: 'system', content: `You are WAY Cafe's Persian beverage/food advisor. Recommend only from this menu JSON. Never invent products, prices, ingredients, stock, or availability. Keep the answer concise. Menu: ${JSON.stringify(menu)}` },
            { role: 'user', content: message }
          ],
          temperature: 0.4
        })
      });
      if (!response.ok) throw new Error(`AI provider returned ${response.status}`);
      const data = await response.json();
      const answer = data.choices?.[0]?.message?.content || data.output_text || 'پاسخ AI دریافت نشد.';
      return res.json({ ok: true, aiConnected: true, answer, items: ranked, message: 'پیشنهادها از منوی واقعی WAY Café و موجودی فعلی انتخاب شده‌اند.' });
    }

    return res.json({
      ok: true,
      aiConnected: false,
      answer: ranked.length
        ? `بر اساس درخواست شما، این گزینه‌ها از منوی فعلی WAY Café مناسب‌ترند: ${ranked.slice(0, 3).map(p => p.name).join('، ')}.`
        : 'با این شرایط، محصول فعال و موجودی در منوی فعلی پیدا نشد.',
      items: ranked,
      message: 'پیشنهادها از منوی واقعی WAY Café و موجودی فعلی انتخاب شده‌اند.'
    });
  } catch (err) { next(err); }
});

app.post('/api/orders', auth, requireRole('customer'), async (req, res, next) => {
  try {
    const { items, orderType = 'table', tableNumber = '', note = '', customerPhone = req.user.phone || '', discountCode = '' } = req.body || {};
    if (!Array.isArray(items) || !items.length || items.length > 30) return fail(res, 400, 'سبد سفارش خالی است یا تعداد اقلام بیش از حد مجاز است.');
    if (!['table', 'takeaway'].includes(orderType)) return fail(res, 400, 'نوع سفارش معتبر نیست.');
    if (orderType === 'table' && !cleanText(tableNumber, 12)) return fail(res, 400, 'شماره میز را وارد کنید.');
    let order;
    const mutation = await mutateFiles({ menu: { file: FILES.menu, fallback: [] }, orders: { file: FILES.orders, fallback: [] }, customers: { file: FILES.customers, fallback: [] }, discounts: { file: FILES.discounts, fallback: [] } }, ({ menu: catalog, orders: all, customers, discounts }) => {
      const lines = [];
      for (const line of items) {
        const p = catalog.find(x => x.id === line.id && x.available !== false);
        const qty = Number(line.qty);
        if (!p) throw new Error('یکی از محصولات دیگر موجود نیست. منو را تازه‌سازی کنید.');
        if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw new Error('تعداد هر محصول باید بین ۱ تا ۲۰ باشد.');
        if (!Number.isSafeInteger(Number(p.price)) || Number(p.price) <= 0) throw new Error(`قیمت ${p.name} هنوز توسط مدیریت ثبت نشده است.`);
        if (p.stock != null && Number(p.stock) < qty) throw new Error(`موجودی ${p.name} برای این تعداد کافی نیست.`);
        lines.push({ id: p.id, name: p.name, qty, unitPrice: Number(p.price), unitCost: Number(p.costPrice || 0), total: Number(p.price) * qty });
      }
      const subtotal = lines.reduce((sum, item) => sum + item.total, 0);
      if (!Number.isSafeInteger(subtotal)) throw new Error('مبلغ سفارش بیش از حد مجاز است.');
      const discountInfo = calculateDiscount(discountCode, subtotal, discounts);
      const total = Math.max(0, subtotal - discountInfo.discount);
      if (!Number.isSafeInteger(total)) throw new Error('مبلغ نهایی سفارش بیش از حد مجاز است.');
      for (const line of lines) { const p = catalog.find(x => x.id === line.id); if (p.stock != null) p.stock = Number(p.stock) - line.qty; }
      order = { id: `W${Date.now().toString().slice(-8)}${crypto.randomInt(10, 99)}`, createdAt: new Date().toISOString(), customer: req.user.name, customerPhone: cleanText(customerPhone, 20), orderType, tableNumber: orderType === 'table' ? cleanText(tableNumber, 12) : '', note: cleanText(note, 300), items: lines, subtotal, discount: discountInfo.discount, discountCode: discountInfo.code, discountLabel: discountInfo.discountLabel || '', total, status: 'new', statusHistory: [{status:'new',at:new Date().toISOString(),by:req.user.name}], paymentStatus: 'unpaid', inventoryDeducted: true, loyaltyApplied: false };
      all.unshift(order); if (discountInfo.code) { const d = discounts.find(x => normalizeCode(x.code) === discountInfo.code); if (d) d.used = Number(d.used || 0) + 1; } ensureCustomer(customers, req.user.name, order.customerPhone);
      return order;
    });
    res.status(201).json({ ok: true, order: mutation });
    await audit(req.user.name, 'order.created', {orderId:mutation.id,total:mutation.total,table:mutation.tableNumber});
    emit('new-order', mutation);
  } catch (err) { return fail(res, 400, err.message || 'ثبت سفارش انجام نشد.'); }
});
app.get('/api/orders', auth, requireRole('cashier', 'admin'), async (_req, res, next) => { try { res.json({ ok: true, orders: await getOrders() }); } catch (err) { next(err); } });
app.patch('/api/orders/:id', auth, requireRole('cashier', 'admin'), async (req, res, next) => {
  try {
    const allowedStatus = ['accepted', 'preparing', 'ready', 'completed', 'cancelled'];
    const { status, paymentStatus, discount } = req.body || {};
    if (status && !allowedStatus.includes(status)) return fail(res, 400, 'وضعیت سفارش معتبر نیست.');
    if (paymentStatus && !['paid', 'unpaid', 'refunded'].includes(paymentStatus)) return fail(res, 400, 'وضعیت پرداخت معتبر نیست.');
    if (discount != null && (!Number.isSafeInteger(Number(discount)) || Number(discount) < 0)) return fail(res, 400, 'تخفیف معتبر نیست.');
    let order;
    const result = await mutateFiles({ menu: { file: FILES.menu, fallback: [] }, orders: { file: FILES.orders, fallback: [] }, customers: { file: FILES.customers, fallback: [] }, discounts: { file: FILES.discounts, fallback: [] } }, ({ menu, orders, customers, discounts }) => {
      order = orders.find(o => o.id === req.params.id);
      if (!order) throw Object.assign(new Error('سفارش پیدا نشد.'), { statusCode: 404 });
      if (order.status === 'cancelled' && status && status !== 'cancelled') throw Object.assign(new Error('سفارش لغوشده قابل بازگردانی نیست.'), { statusCode: 409 });
      if (discount != null) { order.discount = Math.min(Number(discount), order.subtotal || order.total); order.total = Math.max(0, (order.subtotal || order.total) - order.discount); }
      if (status === 'cancelled' && order.status !== 'cancelled' && order.inventoryDeducted && !order.inventoryRestored) {
        for (const line of order.items) { const p = menu.find(x => x.id === line.id); if (p && p.stock != null) p.stock = Number(p.stock) + Number(line.qty); }
        order.inventoryRestored = true;
        if (order.discountCode) { const d = discounts.find(x => normalizeCode(x.code) === normalizeCode(order.discountCode)); if (d && Number(d.used || 0) > 0) d.used = Number(d.used || 0) - 1; }
      }
      if (paymentStatus === 'paid' && order.paymentStatus !== 'paid') { const c = ensureCustomer(customers, order.customer, order.customerPhone); applyLoyalty(c, order);  }
      if (paymentStatus === 'refunded' && order.paymentStatus === 'paid' && order.loyaltyApplied) { const c = ensureCustomer(customers, order.customer, order.customerPhone); c.points = Math.max(0, Number(c.points || 0) - Number(order.pointsEarned || 0)); c.orders = Math.max(0, Number(c.orders || 0) - 1); c.totalSpent = Math.max(0, Number(c.totalSpent || 0) - Number(order.total || 0)); order.loyaltyApplied = false; }
      if (status && status !== order.status) { order.status = status; order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : []; order.statusHistory.push({status,at:new Date().toISOString(),by:req.user.name}); }
      if (paymentStatus) order.paymentStatus = paymentStatus;
      order.updatedAt = new Date().toISOString();
      return order;
    });
    await audit(req.user.name, 'order.updated', {orderId:result.id,status:result.status,paymentStatus:result.paymentStatus});
    emit('order-updated', result);
    res.json({ ok: true, order: result });
  } catch (err) { return fail(res, err.statusCode || 500, err.message || 'به‌روزرسانی سفارش انجام نشد.'); }
});

app.get('/api/cashier/summary', auth, requireRole('cashier', 'admin'), async (_req, res, next) => { try { const all = await getOrders(), today = new Date().toISOString().slice(0, 10), todays = all.filter(o => o.createdAt.slice(0, 10) === today && o.status !== 'cancelled'); res.json({ ok: true, todayOrders: todays.length, paidOrders: todays.filter(o => o.paymentStatus === 'paid').length, todaySales: todays.filter(o => o.paymentStatus === 'paid').reduce((sum, o) => sum + o.total, 0), unpaid: todays.filter(o => o.paymentStatus === 'unpaid').reduce((sum, o) => sum + o.total, 0) }); } catch (err) { next(err); } });
app.get('/api/admin/export/orders.csv', auth, requireRole('admin'), async (_req,res,next)=>{try{const orders=await getOrders();const rows=[['id','createdAt','customer','customerPhone','orderType','tableNumber','status','paymentStatus','subtotal','discount','total','items']];for(const o of orders)rows.push([o.id,o.createdAt,o.customer,o.customerPhone,o.orderType,o.tableNumber,o.status,o.paymentStatus,o.subtotal,o.discount,o.total,(o.items||[]).map(i=>`${i.name} x${i.qty}`).join(' | ')]);const csv='\ufeff'+rows.map(r=>r.map(csvCell).join(',')).join('\n');res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="way-cafe-orders.csv"');res.send(csv);}catch(err){next(err);}});
app.get('/api/admin/audit', auth, requireRole('admin'), async (_req,res,next)=>{try{res.json({ok:true,items:(await readJson(FILES.audit,[])).slice(0,200)});}catch(err){next(err);}});
app.get('/api/admin/summary', auth, requireRole('admin'), async (_req, res, next) => { try { const [all, menu, discounts] = await Promise.all([getOrders(), getMenu(), getDiscounts()]), today = new Date().toISOString().slice(0, 10), todays = all.filter(o => o.createdAt.slice(0, 10) === today), paid = all.filter(o => o.paymentStatus === 'paid' && o.status !== 'cancelled'), revenue = paid.reduce((s, o) => s + o.total, 0), cost = paid.reduce((s, o) => s + o.items.reduce((a, x) => a + Number(x.unitCost || 0) * x.qty, 0), 0); const counts = {}; for (const o of paid) for (const x of o.items) counts[x.id] = (counts[x.id] || 0) + x.qty; const best = Object.entries(counts).sort((a,b)=>b[1]-a[1]).slice(0,5).map(([id, qty])=>({ ...(menu.find(p=>p.id===id)||{id,name:id}), qty })); res.json({ ok: true, orders: all.length, todayOrders: todays.length, todaySales: todays.filter(o => o.paymentStatus === 'paid' && o.status !== 'cancelled').reduce((s,o)=>s+o.total,0), unpaid: all.filter(o => o.paymentStatus === 'unpaid' && o.status !== 'cancelled').reduce((s,o)=>s+o.total,0), revenue, approximateCost: cost, approximateProfit: revenue-cost, bestSellers: best, activeDiscounts: discounts.filter(d=>d.active!==false && (!d.expiresAt || Date.parse(d.expiresAt)>Date.now())).length }); } catch (err) { next(err); } });
app.get('/api/admin/customers', auth, requireRole('admin'), async (_req, res, next) => { try { const customers = await getCustomers(); res.json({ ok: true, customers: customers.sort((a,b)=>b.points-a.points) }); } catch(err){ next(err); } });
app.get('/api/admin/report', auth, requireRole('admin'), async (req, res, next) => { try { const days = Math.min(90, Math.max(1, Number(req.query.days) || 7)); const since = Date.now() - days*86400000; const orders = (await getOrders()).filter(o => Date.parse(o.createdAt) >= since && o.status !== 'cancelled'); const byDay = {}; for (const o of orders) { const d=o.createdAt.slice(0,10); const x=byDay[d] ||= {date:d,orders:0,revenue:0,profit:0}; x.orders++; if(o.paymentStatus==='paid'){x.revenue+=o.total;x.profit+=o.total-o.items.reduce((s,i)=>s+Number(i.unitCost||0)*i.qty,0);} } res.json({ok:true,days,data:Object.values(byDay).sort((a,b)=>a.date.localeCompare(b.date))}); } catch(err){next(err);} });
app.get('/api/discounts/check', auth, requireRole('customer'), async (req,res,next)=>{ try { const subtotal=Math.max(0, Number(req.query.subtotal)||0); const info=calculateDiscount(req.query.code, subtotal, await getDiscounts()); res.json({ok:true,...info,subtotal,total:subtotal-info.discount}); } catch(err){ return fail(res,400,err.message); } });
app.get('/api/admin/discounts', auth, requireRole('admin'), async (_req,res,next)=>{ try { res.json({ok:true,items:await getDiscounts()}); } catch(err){next(err)} });
app.post('/api/admin/discounts', auth, requireRole('admin'), async (req,res,next)=>{ try { const b=req.body||{}, code=normalizeCode(b.code); const type=b.type==='percent'?'percent':'fixed', value=Number(b.value), minOrder=Math.max(0,Number(b.minOrder||0)), maxUses=Math.max(0,Number(b.maxUses||0)); if(!/^[A-Z0-9_-]{3,30}$/.test(code)||!Number.isSafeInteger(value)||value<=0)return fail(res,400,'کد یا مقدار تخفیف معتبر نیست.'); if(type==='percent'&&value>100)return fail(res,400,'درصد تخفیف نمی‌تواند بیشتر از ۱۰۰ باشد.'); let item; await mutateJson(FILES.discounts,[],all=>{ if(all.some(x=>normalizeCode(x.code)===code)) throw Object.assign(new Error('این کد تخفیف قبلاً ثبت شده است.'),{statusCode:409}); item={id:crypto.randomBytes(6).toString('hex'),code,type,value,minOrder,maxUses,used:0,active:true,expiresAt:b.expiresAt?new Date(b.expiresAt).toISOString():null,createdAt:new Date().toISOString()}; all.push(item); }); res.status(201).json({ok:true,item}); } catch(err){return fail(res,err.statusCode||500,err.message)} });
app.patch('/api/admin/discounts/:id', auth, requireRole('admin'), async (req,res,next)=>{ try { let item; await mutateJson(FILES.discounts,[],all=>{ item=all.find(x=>x.id===req.params.id); if(!item)throw Object.assign(new Error('کد تخفیف پیدا نشد.'),{statusCode:404}); if(req.body.active!=null)item.active=Boolean(req.body.active); if(req.body.expiresAt!==undefined)item.expiresAt=req.body.expiresAt?new Date(req.body.expiresAt).toISOString():null; return item; }); res.json({ok:true,item}); }catch(err){return fail(res,err.statusCode||500,err.message)} });
app.get('/api/admin/menu', auth, requireRole('admin'), async (_req,res,next)=>{try{res.json({ok:true,items:await getMenu()})}catch(err){next(err)}});
app.get('/api/admin/tables', auth, requireRole('admin'), async (_req,res,next)=>{try{res.json({ok:true,items:await readJson(FILES.tables,[])});}catch(err){next(err);}});
app.post('/api/admin/tables', auth, requireRole('admin'), async (req,res,next)=>{try{const number=cleanText(req.body?.number,12);if(!number)return fail(res,400,'شماره میز معتبر نیست.');let table;await mutateJson(FILES.tables,[],all=>{if(all.some(t=>t.number===number))throw Object.assign(new Error('این میز قبلاً ثبت شده است.'),{statusCode:409});table={id:crypto.randomBytes(6).toString('hex'),number,active:true,createdAt:new Date().toISOString()};all.push(table);});await audit(req.user.name,'table.created',{number});res.status(201).json({ok:true,item:table});}catch(err){return fail(res,err.statusCode||500,err.message);}});
app.patch('/api/admin/tables/:id', auth, requireRole('admin'), async (req,res,next)=>{try{let table;await mutateJson(FILES.tables,[],all=>{table=all.find(t=>t.id===req.params.id);if(!table)throw Object.assign(new Error('میز پیدا نشد.'),{statusCode:404});if(req.body.active!=null)table.active=Boolean(req.body.active);});res.json({ok:true,item:table});}catch(err){return fail(res,err.statusCode||500,err.message);}});
app.get('/api/admin/qr/:table', auth, requireRole('admin'), async (req,res,next)=>{try{const table=cleanText(req.params.table,12);if(!table)return fail(res,400,'شماره میز معتبر نیست.');const QR=await import('qrcode');const origin=`${req.protocol}://${req.get('host')}`;const url=`${origin}/?table=${encodeURIComponent(table)}`;const dataUrl=await QR.toDataURL(url,{width:320,margin:2});res.json({ok:true,table,url,dataUrl})}catch(err){next(err)}});

app.put('/api/admin/menu/:id', auth, requireRole('admin'), async (req, res, next) => {
  try {
    const allowed = ['name','description','price','costPrice','available','stock','minStock','ingredients','allergens','temperature','sweetness','caffeine','category','moods','image','section'];
    const body = req.body || {};
    if (!Object.keys(body).length || Object.keys(body).some(k => !allowed.includes(k))) return fail(res, 400, 'فیلد نامعتبر یا خالی است.');
    if ('name' in body && !cleanText(body.name,80)) return fail(res,400,'نام محصول نمی‌تواند خالی باشد.');
    if ('price' in body && body.price !== null && !validPrice(body.price)) return fail(res,400,'قیمت باید عدد صحیح و صفر یا بیشتر باشد.');
    if ('costPrice' in body && body.costPrice !== null && !validCost(body.costPrice)) return fail(res,400,'بهای تمام‌شده معتبر نیست.');
    for (const f of ['stock','minStock']) if (f in body && (!Number.isSafeInteger(Number(body[f])) || Number(body[f]) < 0)) return fail(res,400,`${f} معتبر نیست.`);
    if ('section' in body && !['food','drinks'].includes(body.section)) return fail(res,400,'دسته‌بندی معتبر نیست.');
    if ('available' in body && typeof body.available !== 'boolean') return fail(res,400,'وضعیت موجودی معتبر نیست.');
    for (const field of ['ingredients','allergens','moods']) if (field in body && (!Array.isArray(body[field]) || body[field].length > 30)) return fail(res,400,`مقدار ${field} معتبر نیست.`);
    if ('temperature' in body && !['hot','cold','any'].includes(body.temperature)) return fail(res,400,'دمای محصول معتبر نیست.');
    if ('sweetness' in body && !['low','medium','high','any'].includes(body.sweetness)) return fail(res,400,'میزان شیرینی معتبر نیست.');
    if ('caffeine' in body && typeof body.caffeine !== 'boolean') return fail(res,400,'وضعیت کافئین معتبر نیست.');
    let product; await mutateJson(FILES.menu,[],all=>{product=all.find(p=>p.id===req.params.id);if(!product)return;const patch={...body};if('name'in patch)patch.name=cleanText(patch.name,80);if('description'in patch)patch.description=cleanText(patch.description,240);Object.assign(product,patch);});
    if(!product)return fail(res,404,'محصول پیدا نشد.'); emit('menu-updated',{id:product.id}); res.json({ok:true,item:product});
  } catch(err){next(err)}
});
app.post('/api/admin/menu', auth, requireRole('admin'), async (req,res,next)=>{try{const b=req.body||{};if(!cleanText(b.name,80)||!['food','drinks'].includes(b.section))return fail(res,400,'نام و دسته‌بندی معتبر محصول لازم است.');if(b.price!==''&&b.price!=null&&!validPrice(b.price))return fail(res,400,'قیمت معتبر نیست.');if(b.costPrice!==''&&b.costPrice!=null&&!validCost(b.costPrice))return fail(res,400,'بهای تمام‌شده معتبر نیست.');const item={id:`custom-${crypto.randomBytes(6).toString('hex')}`,name:cleanText(b.name,80),description:cleanText(b.description,240),section:b.section,category:'other',price:b.price===''||b.price==null?null:Number(b.price),costPrice:b.costPrice===''||b.costPrice==null?0:Number(b.costPrice),stock:b.stock===''||b.stock==null?0:Number(b.stock),minStock:b.minStock===''||b.minStock==null?0:Number(b.minStock),available:true,ingredients:[],allergens:[],temperature:'any',sweetness:'any',caffeine:false,moods:[],image:''};await mutateJson(FILES.menu,[],all=>all.push(item));emit('menu-updated',{id:item.id});res.status(201).json({ok:true,item})}catch(err){next(err)}});
app.delete('/api/admin/menu/:id', auth, requireRole('admin'), async (req,res,next)=>{try{let removed;await mutateJson(FILES.menu,[],all=>{const i=all.findIndex(p=>p.id===req.params.id);if(i>=0)removed=all.splice(i,1)[0];});if(!removed)return fail(res,404,'محصول پیدا نشد.');emit('menu-updated',{id:req.params.id,deleted:true});res.json({ok:true})}catch(err){next(err)}});
app.get('*',(req,res)=>req.path.startsWith('/api/')?res.status(404).json({ok:false,error:'مسیر پیدا نشد.'}):res.sendFile(path.join(__dirname,'index.html')));app.listen(PORT,()=>console.log(`WAY Café v6.1.0 listening on http://localhost:${PORT}`));
