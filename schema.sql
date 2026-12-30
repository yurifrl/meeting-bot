create table if not exists meetings(
 id uuid primary key default gen_random_uuid(), title text not null, created timestamptz not null default now(),
 source text not null check(source in ('demo','local')), elapsed int not null default 0, playing timestamptz,
 closed boolean not null default false
);
create table if not exists meet_links(
 meeting uuid primary key references meetings on delete cascade,
 code text not null check(code ~ '^[a-z]{3}-[a-z]{4}-[a-z]{3}$')
);
create table if not exists meet_chat(
 meeting uuid references meet_links on delete cascade, code text not null, event text,
 speaker text not null, body text not null, ms bigint not null, bot boolean not null,
 primary key(meeting,code,event)
);
-- Older workspaces had exactly one room. Tag their history before a link can change.
do $chat_rooms$
begin
 -- Serialize migrations without blocking ordinary reads or writes on later boots.
 lock table meet_chat in share update exclusive mode;
 if not exists (
   select 1 from pg_attribute
   where attrelid='meet_chat'::regclass and attname='code' and not attisdropped
 ) then
   alter table meet_chat add column code text;
   update meet_chat c set code=l.code from meet_links l where l.meeting=c.meeting;
   alter table meet_chat drop constraint meet_chat_pkey,
     add primary key(meeting,code,event);
 end if;
end
$chat_rooms$;
create table if not exists segments(
 meeting uuid references meetings, event text, speaker text not null, body text not null, lang text, ms bigint not null,
 primary key(meeting,event)
);
-- A paired browser may invite the Listener. It has no admin privileges.
create table if not exists invite_devices(
 digest text primary key, expires timestamptz not null
);
create table if not exists meet_invites(
 code text not null, event text not null,
 meeting uuid references meetings on delete cascade,
 primary key(code,event)
);
create table if not exists documents(
 meeting uuid references meetings, kind text check(kind in ('notes','canvas')), content jsonb not null, revision int default 0,
 primary key(meeting,kind)
);
create table if not exists processed(
 meeting uuid, event text, primary key(meeting,event), foreign key(meeting,event) references segments
);
create table if not exists presence(
 meeting uuid references meetings, role text, seen timestamptz default now(), primary key(meeting,role)
);

-- Retire the unused port registry on existing installations. Match only
-- Folio's original empty table and its exact sequence. Never cascade.
do $retire$
begin
 if exists (
   select 1 from information_schema.columns
   where table_schema='public' and table_name='desktops'
   having count(*)=2
     and bool_or(column_name='meeting' and data_type='uuid')
     and bool_or(column_name='port' and data_type='integer'
                 and column_default='nextval(''desktop_ports''::regclass)')
 ) and to_regclass('desktop_ports')=to_regclass('public.desktop_ports')
   and exists (
     select 1 from pg_constraint
     where conrelid=to_regclass('public.desktops') and contype='f'
       and confrelid=to_regclass('public.meetings')
   ) then
   lock table public.desktops in access exclusive mode;
   if not exists (select 1 from public.desktops) then
     drop table public.desktops;
     drop sequence public.desktop_ports;
   end if;
 end if;
end
$retire$;
