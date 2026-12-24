require('dotenv').config();
const express = require('express'), cors = require('cors'), bcrypt = require('bcryptjs'),
  jwt = require('jsonwebtoken'), crypto = require('crypto');
const pool = require('./db'), { addEvent, verify } = require('./events'), { buildReport, validateSchedule, LEY, ley, vacDays, yearsBetween, addYears, addMonths, dayBefore } = require('./calc');
const app = express();
app.set('trust proxy', true);
app.use(cors());
app.use(express.json({ limit: '3mb' }));
const S = process.env.JWT_SECRET;
const q = (t, p) => pool.query(t, p).then(r => r.rows);
const h = f => (req, res) => f(req, res).catch(e => { console.error(e); res.status(500).json({ error: e.message }); });
const settings = async () => (await q('select * from settings where id=1'))[0];
const ua = req => String(req.headers['user-agent'] || '').slice(0, 300);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const EFF = 'not exists(select 1 from events s where s.supersedes_id=e.id)';
const TYPES = ['jornada_inicio', 'comida_inicio', 'comida_fin', 'jornada_fin'];
const NEXT = { none: ['jornada_inicio'], jornada_inicio: ['comida_inicio', 'jornada_fin'], comida_inicio: ['comida_fin'], comida_fin: ['jornada_fin'], jornada_fin: [] };

async function auth(req, res, next) {
  try {
    const { id } = jwt.verify((req.headers.authorization || '').slice(7), S);
    const [u] = await q('select u.id,u.name,u.email,u.active,r.name role,r.permissions from users u join roles r on r.id=u.role_id where u.id=$1', [id]);
    if (!u || !u.active) return res.status(401).json({ error: 'No autorizado' });
    req.user = u; next();
  } catch { res.status(401).json({ error: 'No autorizado' }); }
}
const can = (...ps) => (req, res, next) =>
  ps.some(p => req.user.permissions.includes(p)) ? next() : res.status(403).json({ error: 'Sin permiso' });

// ---- publico (solo branding)
app.get('/api/settings', h(async (req, res) => {
  const s = await settings(); res.json({ company_name: s.company_name, primary_color: s.primary_color, logo: s.logo, nav_mode: s.nav_mode, brand_align: s.brand_align, burger_side: s.burger_side, brand_show: s.brand_show });
}));
app.post('/api/login', h(async (req, res) => {
  const { email, password } = req.body;
  const [u] = await q('select * from users where email=$1 and active', [email]);
  if (!u || !(await bcrypt.compare(password || '', u.password_hash))) return res.status(401).json({ error: 'Credenciales invalidas' });
  res.json({ token: jwt.sign({ id: u.id }, S, { expiresIn: '12h' }) });
}));

// ---- nomina: por API key (sistemas externos) o por sesion con permiso
async function payroll(req, res) {
  const { from, to, format } = req.query;
  if (!from || !to) return res.status(400).json({ error: 'from y to requeridos' });
  const st = await settings();
  const users = await q("select id,name,employee_code,to_char(hire_date,'YYYY-MM-DD') hire_date,days_off from users where active order by name");
  const rows = await buildReport(pool, users, from, to, st);
  const emp = {};
  users.forEach(u => emp[u.id] = { employee_code: u.employee_code, name: u.name, ordinary_hours: 0, overtime_double_hours: 0, overtime_triple_hours: 0, absences: 0, delays: 0, justified_days: 0 });
  rows.forEach(r => {
    const e = emp[r.user_id];
    e.ordinary_hours += r.ordinary; e.overtime_double_hours += r.extra_double; e.overtime_triple_hours += r.extra_triple;
    if (r.status === 'Inasistencia') e.absences++; if (r.status === 'Retardo') e.delays++; if (r.color === 'blue') e.justified_days++;
  });
  const list = Object.values(emp).map(e => ({ ...e, ordinary_hours: +e.ordinary_hours.toFixed(2), overtime_double_hours: +e.overtime_double_hours.toFixed(2), overtime_triple_hours: +e.overtime_triple_hours.toFixed(2) }));
  if (format === 'csv') {
    const keys = Object.keys(list[0] || { employee_code: 0 });
    res.type('text/csv').send([keys.join(','), ...list.map(e => keys.map(k => JSON.stringify(e[k] ?? '')).join(','))].join('\n'));
  } else res.json({ period: { from, to }, employees: list });
}
app.get('/api/payroll', (req, res, next) => {
  if (req.headers['x-api-key']) {
    return settings().then(s => (s.payroll_key_hash && sha(req.headers['x-api-key']) === s.payroll_key_hash) ? next() : res.status(401).json({ error: 'API key invalida' })).catch(() => res.status(500).end());
  }
  auth(req, res, () => can('payroll.export')(req, res, next));
}, h(payroll));

app.use('/api', (req, res, next) => ((req.path === '/settings' && req.method === 'GET') || req.path === '/login') ? next() : auth(req, res, next));

app.get('/api/me', h(async (req, res) => {
  const st = await settings();
  const [a] = await q('select 1 from privacy_acceptances where user_id=$1 and version=$2', [req.user.id, st.privacy_version]);
  res.json({ ...req.user, privacy_ok: !!a, home_today: await homeToday(req.user.id) });
}));

// ---- aviso de privacidad
app.get('/api/privacy', h(async (req, res) => { const s = await settings(); res.json({ text: s.privacy_text, version: s.privacy_version }); }));
app.post('/api/privacy/accept', h(async (req, res) => {
  const s = await settings(), sig = String(req.body.signature_name || '').trim();
  if (sig.length < 5) return res.status(400).json({ error: 'Escribe tu nombre completo como firma' });
  await q('insert into privacy_acceptances(user_id,version,signature_name,ip,device) values($1,$2,$3,$4,$5) on conflict do nothing', [req.user.id, s.privacy_version, sig, req.ip, ua(req)]);
  res.json({ ok: true });
}));

// ---- settings (admin)
app.get('/api/settings/admin', can('settings.manage'), h(async (req, res) => { const s = await settings(); delete s.payroll_key_hash; const y = new Date().getFullYear(); res.json({ ...s, lft: { year: y, weekly_limit: ley(y)[0], table: LEY } }); }));
app.put('/api/settings', can('settings.manage'), h(async (req, res) => {
  const b = req.body, sch = {};
  for (let d = 0; d < 7; d++) { const s = (b.schedule || {})[d] || {}; sch[d] = { on: !!s.on, start: s.start || '09:00', end: s.end || '18:00', meal: +s.meal || 0 }; }
  const v = validateSchedule(sch, new Date().getFullYear());
  if (v.errors.length) return res.status(400).json({ error: v.errors.join(' · ') });
  const ok = (x, a) => a.includes(x);
  if (!ok(b.nav_mode, ['classic', 'burger', 'sidebar']) || !ok(b.brand_align, ['left', 'center']) || !ok(b.burger_side, ['left', 'right']) || !ok(b.brand_show, ['both', 'logo', 'text']))
    return res.status(400).json({ error: 'Opciones de barra superior invalidas' });
  await q(`update settings set company_name=$1,primary_color=$2,logo=$3,tolerance_min=$4,timezone=$5,max_ot_day=$6,max_ot_days_week=$7,
    schedule=$8,nav_mode=$9,brand_align=$10,burger_side=$11,brand_show=$12,
    privacy_version=privacy_version+(case when privacy_text is distinct from $13 then 1 else 0 end),privacy_text=$13 where id=1`,
    [b.company_name, b.primary_color, b.logo || null, b.tolerance_min, b.timezone, b.max_ot_day, b.max_ot_days_week, JSON.stringify(sch), b.nav_mode, b.brand_align, b.burger_side, b.brand_show, b.privacy_text]);
  res.json({ ok: true, warnings: v.warnings });
}));
app.post('/api/settings/payroll-key', can('settings.manage'), h(async (req, res) => {
  const key = crypto.randomBytes(24).toString('hex');
  await q('update settings set payroll_key_hash=$1 where id=1', [sha(key)]);
  res.json({ key });
}));

// ---- roles
app.get('/api/roles', can('roles.manage', 'users.manage'), h(async (req, res) => res.json(await q('select * from roles order by id'))));
app.post('/api/roles', can('roles.manage'), h(async (req, res) =>
  res.json((await q('insert into roles(name,permissions) values($1,$2) returning *', [req.body.name, req.body.permissions || []]))[0])));
app.put('/api/roles/:id', can('roles.manage'), h(async (req, res) =>
  res.json((await q('update roles set name=$1,permissions=$2 where id=$3 returning *', [req.body.name, req.body.permissions, req.params.id]))[0])));
app.delete('/api/roles/:id', can('roles.manage'), h(async (req, res) => {
  const [{ n }] = await q('select count(*)::int n from users where role_id=$1', [req.params.id]);
  if (n) return res.status(400).json({ error: 'Hay usuarios con este rol; reasignalos primero' });
  await q('delete from roles where id=$1', [req.params.id]); res.json({ ok: true });
}));

// ---- usuarios
const validPin = p => /^\d{4,8}$/.test(String(p || ''));
app.get('/api/users', can('users.manage', 'records.view_all', 'incidences.manage', 'events.correct', 'profiles.view_all', 'schedules.manage'), h(async (req, res) =>
  res.json(await q("select u.id,u.name,u.email,u.active,u.role_id,u.employee_code,u.position,u.days_off,u.home_days,to_char(u.hire_date,'YYYY-MM-DD') hire_date,(u.pin_hash is not null) has_pin,r.name role from users u join roles r on r.id=u.role_id order by u.name"))));
app.post('/api/users', can('users.manage'), h(async (req, res) => {
  const { name, email, password, role_id, employee_code, pin, position, hire_date, birth_date } = req.body;
  if (pin && !validPin(pin)) return res.status(400).json({ error: 'El NIP debe tener 4 a 8 digitos' });
  res.json((await q('insert into users(name,email,password_hash,role_id,employee_code,pin_hash,position,hire_date,birth_date) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id',
    [name, email, await bcrypt.hash(password, 10), role_id, employee_code || null, pin ? await bcrypt.hash(pin, 10) : null, position || null, hire_date || null, birth_date || null]))[0]);
}));
app.put('/api/users/:id', can('users.manage'), h(async (req, res) => {
  const { name, role_id, active, password, employee_code, pin, position, hire_date, birth_date } = req.body;
  if (pin && !validPin(pin)) return res.status(400).json({ error: 'El NIP debe tener 4 a 8 digitos' });
  await q('update users set name=coalesce($1,name),role_id=coalesce($2,role_id),active=coalesce($3,active),employee_code=coalesce($4,employee_code),position=coalesce($5,position),hire_date=coalesce($6,hire_date),birth_date=coalesce($7,birth_date) where id=$8', [name, role_id, active, employee_code, position || null, hire_date || null, birth_date || null, req.params.id]);
  if (password) await q('update users set password_hash=$1 where id=$2', [await bcrypt.hash(password, 10), req.params.id]);
  if (pin) await q('update users set pin_hash=$1 where id=$2', [await bcrypt.hash(pin, 10), req.params.id]);
  res.json({ ok: true });
}));

// ---- dias de descanso por empleado (RH/admin); cada cambio queda en bitacora inmutable
app.put('/api/users/:id/days-off', can('schedules.manage'), h(async (req, res) => {
  const clean = a => [...new Set(a.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))].sort();
  const [u] = await q('select days_off,home_days from users where id=$1', [req.params.id]);
  if (!u) return res.status(404).json({ error: 'No encontrado' });
  const off = Array.isArray(req.body.days_off) ? clean(req.body.days_off) : u.days_off;
  const home = Array.isArray(req.body.home_days) ? clean(req.body.home_days) : u.home_days;
  if (off.some(d => home.includes(d))) return res.status(400).json({ error: 'Un dia no puede ser descanso y home office a la vez' });
  await q('update users set days_off=$1::int[],home_days=$2::int[] where id=$3', [off, home, req.params.id]);
  const log = (kind, arr) => q('insert into days_off_log(user_id,days_off,kind,changed_by,ip,device) values($1,$2::int[],$3,$4,$5,$6)', [req.params.id, arr, kind, req.user.id, req.ip, ua(req)]);
  if (JSON.stringify(off) !== JSON.stringify(u.days_off)) await log('descanso', off);
  if (JSON.stringify(home) !== JSON.stringify(u.home_days)) await log('home office', home);
  res.json({ ok: true });
}));
app.get('/api/audit/days-off', can('audit.view'), h(async (req, res) => res.json(await q(
  `select l.id,l.days_off,l.kind,l.changed_at,l.ip,l.device,u.name employee,c.name changed_by from days_off_log l
   join users u on u.id=l.user_id left join users c on c.id=l.changed_by order by l.id desc limit 300`))));

// ---- perfil (cada quien ve el suyo; ver otros requiere permiso)
app.get('/api/profile/:id', h(async (req, res) => {
  const id = req.params.id === 'me' ? req.user.id : +req.params.id;
  if (id !== req.user.id && !req.user.permissions.includes('profiles.view_all') && !req.user.permissions.includes('users.manage'))
    return res.status(403).json({ error: 'Sin permiso' });
  const [p] = await q(`select u.id,u.name,u.email,u.employee_code,u.active,u.position,u.days_off,u.home_days,to_char(u.hire_date,'YYYY-MM-DD') hire_date,
    to_char(u.birth_date,'YYYY-MM-DD') birth_date,r.name role from users u join roles r on r.id=u.role_id where u.id=$1`, [id]);
  p ? res.json(p) : res.status(404).json({ error: 'No encontrado' });
}));

// ---- QR dinamico (cambia cada 5 min)
const WIN = 300000, win = () => Math.floor(Date.now() / WIN);
const sign = w => w + '.' + crypto.createHmac('sha256', S).update(String(w)).digest('hex').slice(0, 16);
const signP = (w, uid) => w + '.' + uid + '.' + crypto.createHmac('sha256', S).update(w + ':' + uid).digest('hex').slice(0, 16);
const homeToday = async uid => {
  const st = await settings(), [u] = await q('select home_days from users where id=$1', [uid]);
  const [{ d }] = await q('select extract(dow from now() at time zone $1)::int d', [st.timezone]);
  return !!u && u.home_days.includes(d);
};
app.get('/api/qr', h(async (req, res) => {
  const exp = (win() + 1) * WIN;
  if (req.user.permissions.includes('qr.view')) return res.json({ token: sign(win()), expiresAt: exp });
  if (await homeToday(req.user.id)) return res.json({ token: signP(win(), req.user.id), expiresAt: exp, personal: true });
  res.status(403).json({ error: 'Sin permiso' });
}));

// ---- marcaciones (4 eventos)
const todayOf = async tz => (await q('select (now() at time zone $1)::date::text t', [tz]))[0].t;
async function allowedNext(uid, date) {
  const [last] = await q(`select e.type from events e where e.user_id=$1 and e.work_date=$2 and ${EFF} order by e.ts desc limit 1`, [uid, date]);
  return NEXT[last ? last.type : 'none'];
}
app.get('/api/checkin/next', can('checkin'), h(async (req, res) => {
  const st = await settings(); res.json({ allowed: await allowedNext(req.user.id, await todayOf(st.timezone)) });
}));
const fails = {};
app.post('/api/checkin', can('checkin'), h(async (req, res) => {
  const { token, pin, type } = req.body, st = await settings(), id = req.user.id;
  const [acc] = await q('select 1 from privacy_acceptances where user_id=$1 and version=$2', [id, st.privacy_version]);
  if (!acc) return res.status(403).json({ error: 'Debes aceptar el Aviso de Privacidad' });
  const parts = String(token || '').split('.'), w = parseInt(parts[0]), fresh = w === win() || w === win() - 1;
  let source = 'qr';
  if (parts.length === 3) { // QR personal de home office: solo vale para su dueno y en su dia de home office
    if (!fresh || +parts[1] !== id || signP(w, id) !== token) return res.status(400).json({ error: 'QR invalido, expirado o de otro usuario' });
    if (!(await homeToday(id))) return res.status(403).json({ error: 'Hoy no es tu dia de home office' });
    source = 'qr_home';
  } else if (!fresh || sign(w) !== token) return res.status(400).json({ error: 'QR invalido o expirado' });
  if (!TYPES.includes(type)) return res.status(400).json({ error: 'Tipo de marcacion invalido' });
  const f = fails[id], live = f && Date.now() - f.t < 900000;
  if (live && f.n >= 5) return res.status(429).json({ error: 'NIP bloqueado 15 minutos por intentos fallidos' });
  const [u] = await q('select pin_hash from users where id=$1', [id]);
  if (!u.pin_hash) return res.status(400).json({ error: 'No tienes NIP asignado; pidelo a RH' });
  if (!(await bcrypt.compare(String(pin || ''), u.pin_hash))) { fails[id] = { n: (live ? f.n : 0) + 1, t: Date.now() }; return res.status(401).json({ error: 'NIP incorrecto' }); }
  delete fails[id];
  const date = await todayOf(st.timezone);
  if (!(await allowedNext(id, date)).includes(type)) return res.status(409).json({ error: 'Esa marcacion no corresponde en este momento' });
  await addEvent(pool, { user_id: id, type, work_date: date, source, device: ua(req), ip: req.ip });
  res.json({ type, name: req.user.name });
}));

// ---- correcciones (nunca sobreescriben: agregan un evento que reemplaza al original)
app.post('/api/events/correct', can('events.correct'), h(async (req, res) => {
  const { user_id, work_date, type, time, reason } = req.body;
  if (!reason || reason.trim().length < 5) return res.status(400).json({ error: 'La justificacion es obligatoria' });
  if (!TYPES.includes(type) || !user_id || !work_date || !time) return res.status(400).json({ error: 'Datos incompletos' });
  const st = await settings();
  const [{ ts }] = await q('select ($1::timestamp at time zone $2) ts', [`${work_date} ${time}`, st.timezone]);
  const [orig] = await q(`select e.id from events e where e.user_id=$1 and e.work_date=$2 and e.type=$3 and ${EFF} order by e.ts desc limit 1`, [user_id, work_date, type]);
  res.json(await addEvent(pool, { user_id, type, ts, work_date, source: 'correccion', device: ua(req), ip: req.ip, supersedes_id: orig && orig.id, corrected_by: req.user.id, reason: reason.trim() }));
}));
app.get('/api/audit', can('audit.view'), h(async (req, res) => res.json(await q(
  `select e.id,e.type,e.ts new_ts,to_char(e.work_date,'YYYY-MM-DD') work_date,e.reason,e.device,e.ip,e.created_at,
   u.name employee,u.employee_code,c.name corrected_by,o.ts original_ts
   from events e join users u on u.id=e.user_id left join users c on c.id=e.corrected_by left join events o on o.id=e.supersedes_id
   where e.source='correccion' order by e.id desc limit 500`))));
app.get('/api/audit/verify', can('audit.view'), h(async (req, res) => res.json(await verify(pool))));

// ---- incidencias
app.get('/api/incidences', can('incidences.manage', 'records.view_own'), h(async (req, res) => {
  const mine = !req.user.permissions.includes('incidences.manage');
  res.json(await q(`select i.id,i.type,to_char(i.date_from,'YYYY-MM-DD') date_from,to_char(i.date_to,'YYYY-MM-DD') date_to,i.minutes,i.notes,i.created_at,i.voided_at,i.void_reason,
    u.name employee,c.name created_by from incidences i join users u on u.id=i.user_id left join users c on c.id=i.created_by
    where ($1::boolean is false or i.user_id=$2) order by i.id desc limit 500`, [mine, req.user.id]));
}));
app.post('/api/incidences', can('incidences.manage'), h(async (req, res) => {
  const b = req.body;
  if (b.date_to < b.date_from) return res.status(400).json({ error: 'Rango de fechas invalido' });
  res.json((await q('insert into incidences(user_id,type,date_from,date_to,minutes,notes,created_by) values($1,$2,$3,$4,$5,$6,$7) returning id',
    [b.user_id, b.type, b.date_from, b.date_to, b.minutes || null, b.notes || null, req.user.id]))[0]);
}));
app.put('/api/incidences/:id/void', can('incidences.manage'), h(async (req, res) => {
  if (!req.body.reason || req.body.reason.trim().length < 5) return res.status(400).json({ error: 'Motivo obligatorio' });
  await q('update incidences set voided_at=now(),voided_by=$1,void_reason=$2 where id=$3 and voided_at is null', [req.user.id, req.body.reason.trim(), req.params.id]);
  res.json({ ok: true });
}));

// ---- vacaciones (solicitudes) y notificaciones
const folio = id => 'VAC-' + String(id).padStart(4, '0');
const fmtD = s => s.split('-').reverse().join('/');
const workdays = (from, to, sch, off) => {
  let n = 0;
  for (let d = new Date(from + 'T00:00:00Z'); d <= new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
    const w = d.getUTCDay(); if (sch[w] && sch[w].on && !(off || []).includes(w)) n++;
  }
  return n;
};
// Solicitud de personal de RH (su rol tiene vacations.approve) => la autoriza solo quien tenga vacations.approve_hr. Nadie autoriza la propia.
const needPerm = isHr => isHr ? 'vacations.approve_hr' : 'vacations.approve';
const canDecide = (perms, isHr, ownerId, meId) => ownerId !== meId && perms.includes(needPerm(isHr));
const notify = async (ids, text, link) => { for (const id of ids) await q('insert into notifications(user_id,text,link) values($1,$2,$3)', [id, text, link]); };
const VQ = `select v.id,v.user_id,to_char(v.date_from,'YYYY-MM-DD') date_from,to_char(v.date_to,'YYYY-MM-DD') date_to,v.days,v.notes,v.status,
  v.created_at,v.decided_at,v.decision_note,u.name employee,u.employee_code,('vacations.approve'=any(r.permissions)) is_hr,d.name decided_by
  from vacation_requests v join users u on u.id=v.user_id join roles r on r.id=u.role_id left join users d on d.id=v.decided_by`;

app.get('/api/vacations', can('vacations.request', 'vacations.approve', 'vacations.approve_hr'), h(async (req, res) => {
  const P = req.user.permissions;
  const rows = await q(VQ + " order by (v.status='pendiente') desc, v.id desc limit 300");
  res.json(rows.filter(v => v.user_id === req.user.id || P.includes(needPerm(v.is_hr)))
    .map(v => ({ ...v, folio: folio(v.id), mine: v.user_id === req.user.id, can_decide: v.status === 'pendiente' && canDecide(P, v.is_hr, v.user_id, req.user.id) })));
}));
app.post('/api/vacations', can('vacations.request'), h(async (req, res) => {
  const { date_from, date_to, notes } = req.body, re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(date_from || '') || !re.test(date_to || '') || date_to < date_from || (new Date(date_to) - new Date(date_from)) / 864e5 > 120)
    return res.status(400).json({ error: 'Rango de fechas invalido' });
  const st = await settings();
  if (date_from < await todayOf(st.timezone)) return res.status(400).json({ error: 'La fecha de inicio no puede ser anterior a hoy' });
  const [me] = await q('select days_off from users where id=$1', [req.user.id]);
  const days = workdays(date_from, date_to, st.schedule, me.days_off);
  if (!days) return res.status(400).json({ error: 'El rango no incluye dias laborables' });
  const [bal] = await balances(req.user.id);
  if (bal.no_hire) return res.status(400).json({ error: 'RH debe registrar tu fecha de ingreso' });
  if (days > bal.available) return res.status(400).json({ error: `Solo tienes ${bal.available} dias de vacaciones disponibles y solicitas ${days}` });
  const [ov] = await q("select 1 from vacation_requests where user_id=$1 and status in ('pendiente','aprobada') and date_from<=$3 and date_to>=$2", [req.user.id, date_from, date_to]);
  if (ov) return res.status(409).json({ error: 'Ya tienes una solicitud en esas fechas' });
  const [v] = await q('insert into vacation_requests(user_id,date_from,date_to,days,notes) values($1,$2,$3,$4,$5) returning id', [req.user.id, date_from, date_to, days, (notes || '').slice(0, 300) || null]);
  const isHr = req.user.permissions.includes('vacations.approve');
  const ids = (await q('select u.id from users u join roles r on r.id=u.role_id where u.active and $1::text=any(r.permissions) and u.id<>$2', [needPerm(isHr), req.user.id])).map(x => x.id);
  await notify(ids, `Nueva solicitud ${folio(v.id)} de ${req.user.name}: vacaciones del ${fmtD(date_from)} al ${fmtD(date_to)} (${days} dias laborables). Pendiente de autorizacion.`, '/vacations');
  res.json({ ok: true, folio: folio(v.id), warning: ids.length ? null : 'No hay nadie con permiso para autorizarla; avisa al administrador.' });
}));
app.put('/api/vacations/:id/decide', can('vacations.approve', 'vacations.approve_hr'), h(async (req, res) => {
  const [v] = await q(VQ + ' where v.id=$1', [req.params.id]);
  if (!v) return res.status(404).json({ error: 'No encontrada' });
  if (v.status !== 'pendiente') return res.status(409).json({ error: 'La solicitud ya fue resuelta' });
  if (v.user_id === req.user.id) return res.status(403).json({ error: 'No puedes autorizar tu propia solicitud' });
  if (!canDecide(req.user.permissions, v.is_hr, v.user_id, req.user.id))
    return res.status(403).json({ error: v.is_hr ? 'Las vacaciones del personal de RH solo las autoriza quien tenga ese permiso' : 'Sin permiso' });
  const { approve, note } = req.body;
  if (!approve && (!note || note.trim().length < 3)) return res.status(400).json({ error: 'El motivo es obligatorio al rechazar' });
  await q('update vacation_requests set status=$1,decided_by=$2,decided_at=now(),decision_note=$3 where id=$4', [approve ? 'aprobada' : 'rechazada', req.user.id, note ? note.trim() : null, v.id]);
  if (approve) await q("insert into incidences(user_id,type,date_from,date_to,notes,created_by) values($1,'vacaciones',$2,$3,$4,$5)", [v.user_id, v.date_from, v.date_to, 'Solicitud ' + folio(v.id), req.user.id]);
  await notify([v.user_id], `Tu solicitud ${folio(v.id)} fue ${approve ? 'aprobada' : 'rechazada'} por ${req.user.name}` + (approve ? '.' : `: ${note.trim()}`), '/vacations');
  res.json({ ok: true });
}));
app.put('/api/vacations/:id/cancel', can('vacations.request'), h(async (req, res) => {
  const r = await q("update vacation_requests set status='cancelada' where id=$1 and user_id=$2 and status='pendiente' returning id", [req.params.id, req.user.id]);
  r.length ? res.json({ ok: true }) : res.status(409).json({ error: 'Solo puedes cancelar tus solicitudes pendientes' });
}));
// ---- saldo de vacaciones por antiguedad (Art. 76 LFT, reforma 2023) y ajustes
async function balances(onlyId) {
  const st = await settings(), today = await todayOf(st.timezone);
  const rows = await q(`select u.id,u.name,u.employee_code,to_char(u.hire_date,'YYYY-MM-DD') hire_date,
    coalesce((select sum(days) from vacation_requests where user_id=u.id and status='aprobada'),0)::int approved,
    coalesce((select sum(days) from vacation_requests where user_id=u.id and status='pendiente'),0)::int pending,
    coalesce((select sum(days) from vacation_adjustments where user_id=u.id),0)::int adjustments
    from users u where u.active and ($1::int is null or u.id=$1) order by u.name`, [onlyId || null]);
  return rows.map(r => {
    if (!r.hire_date) return { ...r, years: 0, entitled: 0, available: 0, periods: [], no_hire: true };
    const years = yearsBetween(r.hire_date, today), periods = []; let entitled = 0;
    for (let k = 1; k <= years; k++) {
      const end = addYears(r.hire_date, k); entitled += vacDays(k);
      periods.push({ year: k, from: addYears(r.hire_date, k - 1), to: dayBefore(end), days: vacDays(k), deadline: addMonths(end, 6) });
    }
    return { ...r, years, entitled, periods, available: entitled + r.adjustments - r.approved - r.pending };
  });
}
app.get('/api/vacations/balance/:id', h(async (req, res) => {
  const id = req.params.id === 'me' ? req.user.id : +req.params.id, P = req.user.permissions;
  if (id !== req.user.id && !['vacations.approve', 'vacations.approve_hr', 'vacations.adjust'].some(p => P.includes(p))) return res.status(403).json({ error: 'Sin permiso' });
  const [b] = await balances(id);
  b ? res.json(b) : res.status(404).json({ error: 'No encontrado' });
}));
app.get('/api/vacations/balances', can('vacations.approve', 'vacations.approve_hr', 'vacations.adjust'), h(async (req, res) =>
  res.json((await balances()).map(({ periods, ...r }) => r))));
app.post('/api/vacations/adjust', can('vacations.adjust'), h(async (req, res) => {
  const { user_id, days, reason } = req.body, n = Number(days);
  if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 60) return res.status(400).json({ error: 'Dias invalidos (entero distinto de 0, maximo 60)' });
  if (!reason || reason.trim().length < 5) return res.status(400).json({ error: 'El motivo es obligatorio' });
  if (+user_id === req.user.id) return res.status(403).json({ error: 'No puedes ajustar tu propio saldo' });
  await q('insert into vacation_adjustments(user_id,days,reason,created_by) values($1,$2,$3,$4)', [user_id, n, reason.trim(), req.user.id]);
  await notify([+user_id], `RH ajusto tu saldo de vacaciones (${n > 0 ? '+' : ''}${n} dias): ${reason.trim()}`, '/vacations');
  res.json({ ok: true });
}));

app.get('/api/notifications', h(async (req, res) => {
  const items = await q('select id,text,link,created_at,read_at from notifications where user_id=$1 order by id desc limit 20', [req.user.id]);
  const [{ n }] = await q('select count(*)::int n from notifications where user_id=$1 and read_at is null', [req.user.id]);
  const pend = await q("select v.user_id,('vacations.approve'=any(r.permissions)) is_hr from vacation_requests v join users u on u.id=v.user_id join roles r on r.id=u.role_id where v.status='pendiente'");
  res.json({ items, unread: n, pending: pend.filter(v => canDecide(req.user.permissions, v.is_hr, v.user_id, req.user.id)).length });
}));
app.post('/api/notifications/read', h(async (req, res) => {
  if (req.body.id) await q('update notifications set read_at=now() where id=$1 and user_id=$2', [req.body.id, req.user.id]);
  else await q('update notifications set read_at=now() where user_id=$1 and read_at is null', [req.user.id]);
  res.json({ ok: true });
}));

// ---- reporte de jornada
app.get('/api/report', can('records.view_all', 'records.view_own'), h(async (req, res) => {
  const { from, to, user_id } = req.query;
  if (!from || !to || (new Date(to) - new Date(from)) / 864e5 > 366) return res.status(400).json({ error: 'Rango invalido (max. 1 anio)' });
  const all = req.user.permissions.includes('records.view_all');
  const users = all
    ? await q("select id,name,employee_code,to_char(hire_date,'YYYY-MM-DD') hire_date,days_off from users where active and ($1::int is null or id=$1)", [user_id || null])
    : await q("select id,name,employee_code,to_char(hire_date,'YYYY-MM-DD') hire_date,days_off from users where id=$1", [req.user.id]);
  res.json(await buildReport(pool, users, from, to, await settings()));
}));

app.listen(process.env.PORT || 3000, () => console.log('API lista'));
