create table if not exists roles(
  id serial primary key,
  name text unique not null,
  permissions text[] not null default '{}'
);
create table if not exists users(
  id serial primary key,
  name text not null,
  email text unique not null,
  password_hash text not null,
  role_id int not null references roles(id),
  active boolean not null default true
);
alter table users add column if not exists employee_code text unique;
alter table users add column if not exists pin_hash text;

create table if not exists records(
  id serial primary key,
  user_id int not null references users(id),
  work_date date not null,
  check_in timestamptz not null default now(),
  check_out timestamptz,
  unique(user_id, work_date)
); -- legado (v1); ya no se usa

create table if not exists settings(
  id int primary key default 1 check (id=1),
  company_name text not null default 'Mi Empresa',
  primary_color text not null default '#2563eb',
  logo text,
  work_start text not null default '09:00',
  tolerance_min int not null default 10,
  timezone text not null default 'America/Mexico_City'
);
alter table settings add column if not exists daily_hours numeric not null default 8;
alter table settings add column if not exists max_ot_day numeric not null default 4;
alter table settings add column if not exists max_ot_days_week int not null default 4;
alter table settings add column if not exists privacy_version int not null default 1;
alter table settings add column if not exists payroll_key_hash text;
alter table settings add column if not exists privacy_text text not null default
 'AVISO DE PRIVACIDAD (PLANTILLA - sustituir por el aviso aprobado por el area legal). La empresa es responsable del tratamiento de sus datos personales (nombre, codigo de empleado, horarios de entrada y salida, dispositivo e IP desde donde registra) con la finalidad de controlar la asistencia y la jornada laboral conforme a la Ley Federal del Trabajo, calcular tiempo extraordinario y cumplir requerimientos de autoridades laborales. No se recaban datos biometricos ni de geolocalizacion. Puede ejercer sus derechos ARCO ante el area de Recursos Humanos.';

-- Bitacora de eventos: SOLO se agregan filas (nunca se editan ni borran)
create table if not exists events(
  id bigserial primary key,
  user_id int not null references users(id),
  type text not null check (type in ('jornada_inicio','comida_inicio','comida_fin','jornada_fin')),
  ts timestamptz not null,
  work_date date not null,
  source text not null default 'qr',
  device text, ip text,
  supersedes_id bigint references events(id),
  corrected_by int references users(id),
  reason text,
  created_at timestamptz not null default now(),
  prev_hash text not null,
  hash text not null
);
create index if not exists events_user_date on events(user_id, work_date);

create table if not exists incidences(
  id serial primary key,
  user_id int not null references users(id),
  type text not null check (type in ('falta_justificada','lactancia','vacaciones','incapacidad','ley_silla')),
  date_from date not null,
  date_to date not null,
  minutes int,
  notes text,
  created_by int references users(id),
  created_at timestamptz not null default now(),
  voided_at timestamptz, voided_by int references users(id), void_reason text
);

create table if not exists privacy_acceptances(
  id serial primary key,
  user_id int not null references users(id),
  version int not null,
  signature_name text not null,
  accepted_at timestamptz not null default now(),
  ip text, device text,
  unique(user_id, version)
);

create or replace function no_mutate() returns trigger as $$
begin raise exception 'Tabla inmutable: % no permitido en %', tg_op, tg_table_name; end $$ language plpgsql;
drop trigger if exists events_immutable on events;
create trigger events_immutable before update or delete on events for each row execute function no_mutate();
drop trigger if exists events_no_truncate on events;
create trigger events_no_truncate before truncate on events for each statement execute function no_mutate();
drop trigger if exists privacy_immutable on privacy_acceptances;
create trigger privacy_immutable before update or delete on privacy_acceptances for each row execute function no_mutate();

alter table users add column if not exists hire_date date;
alter table users add column if not exists birth_date date;
alter table users add column if not exists position text;

alter table users add column if not exists days_off int[] not null default '{}';
alter table settings add column if not exists schedule jsonb not null default '{"0":{"on":false,"start":"09:00","end":"18:00","meal":60},"1":{"on":true,"start":"09:00","end":"18:00","meal":60},"2":{"on":true,"start":"09:00","end":"18:00","meal":60},"3":{"on":true,"start":"09:00","end":"18:00","meal":60},"4":{"on":true,"start":"09:00","end":"18:00","meal":60},"5":{"on":true,"start":"09:00","end":"18:00","meal":60},"6":{"on":false,"start":"09:00","end":"18:00","meal":60}}'::jsonb;
alter table settings add column if not exists nav_mode text not null default 'classic';
alter table settings add column if not exists brand_align text not null default 'left';
alter table settings add column if not exists burger_side text not null default 'left';
alter table settings add column if not exists brand_show text not null default 'both';

create table if not exists days_off_log(
  id serial primary key,
  user_id int not null references users(id),
  days_off int[] not null,
  changed_by int references users(id),
  changed_at timestamptz not null default now(),
  ip text, device text
);
drop trigger if exists days_off_log_immutable on days_off_log;
create trigger days_off_log_immutable before update or delete on days_off_log for each row execute function no_mutate();

create table if not exists vacation_requests(
  id serial primary key,
  user_id int not null references users(id),
  date_from date not null, date_to date not null, days int not null, notes text,
  status text not null default 'pendiente' check (status in ('pendiente','aprobada','rechazada','cancelada')),
  created_at timestamptz not null default now(),
  decided_by int references users(id), decided_at timestamptz, decision_note text
);
create table if not exists notifications(
  id serial primary key,
  user_id int not null references users(id),
  text text not null, link text,
  created_at timestamptz not null default now(), read_at timestamptz
);
create index if not exists notif_user on notifications(user_id, read_at);
alter table settings alter column nav_mode set default 'sidebar';
alter table settings alter column primary_color set default '#6200ee';

alter table users add column if not exists home_days int[] not null default '{}';
alter table days_off_log add column if not exists kind text not null default 'descanso';
create table if not exists vacation_adjustments(
  id serial primary key,
  user_id int not null references users(id),
  days int not null, reason text not null,
  created_by int references users(id),
  created_at timestamptz not null default now()
);
drop trigger if exists vac_adj_immutable on vacation_adjustments;
create trigger vac_adj_immutable before update or delete on vacation_adjustments for each row execute function no_mutate();
