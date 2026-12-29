-- ISTATNI · registration tables (only the "auth" Edge Function can read/write them)
create extension if not exists pgcrypto;
create table if not exists public.app_users (
  id uuid primary key default gen_random_uuid(),
  full_name text not null check (length(full_name) between 2 and 80),
  phone text not null unique check (phone ~ '^[1-9][0-9]{7,14}$'),
  role text not null default 'buyer' check (role in ('buyer','owner','driver')),
  verified_at timestamptz not null default now(),
  last_login_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists public.otp_codes (
  id bigint generated always as identity primary key,
  phone text not null, code_hash text not null, full_name text, role text, ip text,
  attempts int not null default 0, expires_at timestamptz not null, consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists otp_codes_phone_idx on public.otp_codes(phone, created_at desc);
create index if not exists otp_codes_ip_idx on public.otp_codes(ip, created_at desc);
create table if not exists public.user_sessions (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.app_users(id) on delete cascade,
  token_hash text not null unique, user_agent text, expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.app_users enable row level security;
alter table public.otp_codes enable row level security;
alter table public.user_sessions enable row level security;
revoke all on public.app_users, public.otp_codes, public.user_sessions from anon, authenticated;
