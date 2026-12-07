WAY Café 6.0 | Smart AI Café Ordering Platform
طراح و ایده‌پرداز: Hamed Saffar

نسخه 6.1 برای اجرای واقعی تک‌شعبه‌ای و استقرار رایگان اولیه: PWA، سفارش آنلاین، صندوق، مدیریت، موجودی، باشگاه مشتریان و دستیار هوشمند.

اجرای سریع محلی:
1) Node.js 20+ نصب باشد.
2) npm install
3) .env.example را به .env کپی کنید.
4) هر سه PIN را تغییر دهید.
5) npm start
6) http://localhost:3000

اجرای Docker:
1) .env را بسازید.
2) docker compose up -d --build
3) برنامه روی پورت 3000 اجرا می‌شود.

قابلیت‌ها:
- PWA موبایل/دسکتاپ و نصب از مرورگر
- منوی تصویری و QR میز
- سفارش میز و بیرون‌بر
- قیمت‌گذاری و موجودی سمت سرور
- کسر/بازگشت موجودی
- صندوق و اعلان زنده سفارش با SSE
- وضعیت سفارش و تاریخچه وضعیت
- وضعیت پرداخت داخلی صندوق
- باشگاه مشتریان و سطوح Bronze/Silver/Gold/Diamond
- کد تخفیف
- گزارش فروش، سود تقریبی و پرفروش‌ها
- خروجی CSV سفارش‌ها
- لاگ فعالیت‌های مدیریتی
- مدیریت میزها
- AI Barista اختیاری با API سازگار با OpenAI
- AI فقط از منوی واقعی و موجودی فعلی پیشنهاد می‌دهد
- نشست HttpOnly، محدودیت ورود، هدرهای امنیتی و Origin check
- نوشتن اتمیک و صف‌بندی تغییرات فایل
- Docker volume برای حفظ data

AI:
AI_API_URL=https://your-provider.example/v1/chat/completions
AI_API_KEY=your-secret-key
AI_MODEL=gpt-4o-mini
کلید AI فقط سمت سرور نگهداری می‌شود.

معماری فعلی:
ذخیره‌سازی JSON اتمیک برای یک شعبه/سرور مناسب است. برای چندشعبه، چند سرور هم‌زمان و مقیاس بالا، مرحله بعدی PostgreSQL + Redis/session store + object storage + payment gateway واقعی است.

انتشار رایگان پیشنهادی:
- Render Free برای اجرای Node.js.
- Supabase Free برای PostgreSQL و نگهداری دائمی داده‌ها.
- DATABASE_URL را از Supabase در Environment Variables قرار دهید.
- PINهای سه نقش را در Environment Variables تنظیم کنید.

انتشار عمومی:
- HTTPS الزامی است.
- PIN نمونه ممنوع است.
- data باید روی volume پایدار باشد.
- بکاپ منظم از data بگیرید.
- اتصال درگاه پرداخت واقعی نیازمند API/merchant credentials همان درگاه است؛ paid فعلی وضعیت داخلی صندوق است.
