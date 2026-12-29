-- ISTATNI · قاعدة بيانات التطبيق (Supabase / PostgreSQL)
-- انسخ كل هذا والصقه في: Supabase → SQL Editor → New query → Run

-- 1) الإعلانات اللي ينشرها البائعون من التطبيق
create table if not exists listings (
  id          bigint generated always as identity primary key,
  type        text not null check (type in ('produce','tree','land','nursery')),
  name        text not null,
  gov         text not null,            -- رمز المحافظة مثل om-ma
  wil         text,                     -- الولاية
  owner       text not null,            -- اسم البائع أو المشتل
  fruit       text,                     -- نوع الثمرة (pom, mango, lime ...)
  price       numeric(10,3) not null,   -- سعر الكيلو أو الشتلة أو الإيجار (ر.ع)
  stock       numeric(10,2),            -- الكمية المتوفرة (كجم أو عدد الشتلات)
  yield_kg    numeric(10,2),            -- الإنتاج المتوقع للشجرة
  size        text,                     -- مساحة الأرض
  photo       text,                     -- صورة مصغّرة (data URL)
  device      text,
  created_at  timestamptz not null default now()
);

-- 2) الطلبات
create table if not exists orders (
  id          bigint generated always as identity primary key,
  no          text not null unique,     -- رقم الطلب IST-xxxx
  device      text not null,            -- جهاز المشتري
  buyer       text,
  seller      text,
  item        text not null,
  kind        text,                     -- produce / tree / land / nursery
  qty_txt     text,
  total       numeric(10,3) not null,   -- المبلغ (ر.ع)
  delivery    boolean default false,
  cold        boolean default false,
  cod         boolean default false,    -- الدفع عند الاستلام
  step        int default 2,            -- 2 جديد، 3 مقبول/في الطريق، 4 تم الاستلام
  rated       numeric(3,2),
  art         jsonb,
  gov         text,
  created_at  timestamptz not null default now()
);

-- 3) المفضلة
create table if not exists favorites (
  id          bigint generated always as identity primary key,
  device      text not null,
  listing_id  bigint not null,
  created_at  timestamptz not null default now(),
  unique (device, listing_id)
);

-- 4) التقييمات بعد الاستلام
create table if not exists reviews (
  id          bigint generated always as identity primary key,
  order_no    text not null,             -- رقم الطلب (يشمل طلبات العرض الجاهزة)
  device      text,
  quality     int check (quality between 1 and 5),
  freshness   int check (freshness between 1 and 5),
  packing     int check (packing between 1 and 5),
  average     numeric(3,2),
  created_at  timestamptz not null default now()
);

-- صلاحيات العرض: التطبيق نموذج أولي بدون تسجيل دخول، فنسمح بالقراءة والكتابة بالمفتاح العام.
alter table listings  enable row level security;
alter table orders    enable row level security;
alter table favorites enable row level security;
alter table reviews   enable row level security;
create policy "demo all" on listings  for all to anon using (true) with check (true);
create policy "demo all" on orders    for all to anon using (true) with check (true);
create policy "demo all" on favorites for all to anon using (true) with check (true);
create policy "demo all" on reviews   for all to anon using (true) with check (true);
