create table if not exists meetings(
 id uuid primary key default gen_random_uuid(), title text not null, created timestamptz not null default now(),
 source text not null check(source in ('demo','local')), elapsed int not null default 0, playing timestamptz,
 closed boolean not null default false
);
create table if not exists meet_links(
 meeting uuid primary key references meetings on delete cascade,
 code text not null check(code ~ '^[a-z]{3}-[a-z]{4}-[a-z]{3}$')
);
create table if not exists segments(
 meeting uuid references meetings, event text, speaker text not null, body text not null, lang text, ms bigint not null,
 primary key(meeting,event)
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
create sequence if not exists desktop_ports minvalue 16000 maxvalue 29999;
create table if not exists desktops (
 meeting uuid primary key references meetings,
 port integer unique not null default nextval('desktop_ports') check(port=6082 or port between 16000 and 29999)
);
