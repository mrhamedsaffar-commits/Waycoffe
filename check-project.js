import fs from 'node:fs';
import path from 'node:path';
const root = process.cwd();
const menuPath = path.join(root, 'data', 'menu.json');
const menu = JSON.parse(fs.readFileSync(menuPath, 'utf8'));
const errors = [];
const ids = new Set();
if (!Array.isArray(menu) || menu.length === 0) errors.push('فهرست منو خالی یا نامعتبر است.');
for (const [index, item] of menu.entries()) {
  const at = `آیتم ${index + 1}`;
  if (!item.id || ids.has(item.id)) errors.push(`${at}: شناسه خالی یا تکراری است.`);
  ids.add(item.id);
  if (!item.name) errors.push(`${at}: نام محصول ثبت نشده است.`);
  if (!['food', 'drinks'].includes(item.section)) errors.push(`${at}: دسته باید food یا drinks باشد.`);
  if (item.price !== null && (!Number.isSafeInteger(Number(item.price)) || Number(item.price) < 0)) errors.push(`${at}: قیمت نامعتبر است.`);
  if (item.image) {
    const imagePath = path.join(root, 'public', item.image.replace(/^\//, ''));
    if (!fs.existsSync(imagePath)) errors.push(`${at}: تصویر پیدا نشد (${item.image}).`);
  }
}
for (const file of ['server.js', 'public/app.js', 'public/index.html', 'public/style.css', '.env.example']) {
  if (!fs.existsSync(path.join(root, file))) errors.push(`فایل ضروری پیدا نشد: ${file}`);
}
if (errors.length) {
  console.error('بررسی پروژه ناموفق بود:');
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(`بررسی موفق: ${menu.length} محصول، شناسه‌های یکتا و تصاویر موجود.`);
console.log('این بررسی ساختاری است و جایگزین تست کامل سرور و آزمون میدانی نیست.');
