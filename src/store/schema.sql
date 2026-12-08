create table if not exists keys (
  id text primary key,
  provider text not null,
  label text not null default '',
  secret text not null,
  hint text not null default '',
  fingerprint text not null,
  status text not null default 'active',
  created_at integer not null,
  last_ok_at integer not null default 0,
  last_error text,
  cooldown_until integer not null default 0,
  unique (provider, fingerprint)
);
create index if not exists keys_by_provider on keys(provider, status);

create table if not exists providers (
  id text primary key,
  base_url text,
  account text,
  rpm integer,
  rpd integer,
  tpd integer,
  models_at integer not null default 0,
  limits_at integer not null default 0,
  note text
);

create table if not exists models (
  provider text not null,
  id text not null,
  tier text not null default 'mid',
  vision integer not null default 0,
  embed integer not null default 0,
  caps text not null default '',
  caps_at integer not null default 0,
  quality real not null default 0,
  quality_at integer not null default 0,
  seen_at integer not null,
  gone_until integer not null default 0,
  primary key (provider, id)
);

create table if not exists usage (
  key_id text not null,
  win text not null,
  bucket integer not null,
  req integer not null default 0,
  tok integer not null default 0,
  primary key (key_id, win, bucket)
);

create table if not exists stats (
  key_id text primary key,
  ok integer not null default 0,
  fail integer not null default 0,
  ewma_ms real not null default 0,
  last_ms real not null default 0,
  streak integer not null default 0,
  open_until integer not null default 0,
  ttfb_ms real not null default 0,
  n429 integer not null default 0,
  n401 integer not null default 0
);

create table if not exists app_usage (
  app text not null,
  bucket integer not null,
  req integer not null default 0,
  tok integer not null default 0,
  primary key (app, bucket)
);

create table if not exists app_policy (
  app text primary key,
  rpm integer,
  rpd integer,
  tpd integer
);

create table if not exists app_daily (
  app text primary key,
  day integer not null,
  req integer not null default 0,
  tok integer not null default 0
);

create table if not exists meta (
  k text primary key,
  v text not null
);

create table if not exists sticks (
  hash text primary key,
  provider text not null,
  model text not null,
  at integer not null
);

create table if not exists events (
  id integer primary key autoincrement,
  at integer not null,
  level text not null,
  msg text not null,
  data text
);

create table if not exists tokens (
  id text primary key,
  label text not null,
  hash text not null unique,
  hint text not null default '',
  rpm integer,
  rpd integer,
  tpd integer,
  models text not null default '',
  admin integer not null default 0,
  created_at integer not null,
  last_used_at integer not null default 0,
  revoked_at integer not null default 0
);
create index if not exists tokens_by_hash on tokens(hash);

create table if not exists idempotency (
  key text primary key,
  status text not null,
  body text,
  code integer not null default 0,
  at integer not null,
  expires_at integer not null
);

create table if not exists response_cache (
  key text primary key,
  body text not null,
  at integer not null,
  expires_at integer not null
);


