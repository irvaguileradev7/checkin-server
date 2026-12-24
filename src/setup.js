const fs = require('fs'), path = require('path'), bcrypt = require('bcryptjs');
const pool = require('./db'), { addEvent } = require('./events');
const BASE = ['records.view_all','records.view_own','records.export','users.manage','roles.manage','settings.manage','qr.view','checkin'];
const NEW = ['incidences.manage','events.correct','audit.view','payroll.export','profiles.view_all','schedules.manage','vacations.request','vacations.approve','vacations.approve_hr','vacations.adjust'];
(async () => {
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  const defaults = {
    administrador: [...BASE, ...NEW],
    rrhh: ['records.view_all','records.view_own','records.export','users.manage','qr.view','checkin', ...NEW.filter(x => x !== 'vacations.approve_hr')],
    empleado: ['records.view_own','checkin','vacations.request'],
    moderador: ['records.view_all','checkin','audit.view','vacations.request'],
  };
  for (const [n, p] of Object.entries(defaults)) {
    await pool.query('insert into roles(name,permissions) values($1,$2) on conflict(name) do nothing', [n, p]);
    // en instalaciones existentes: agrega los permisos nuevos sin quitar los personalizados
    await pool.query(`update roles set permissions=(select array(select distinct unnest(permissions||$2::text[]))) where name=$1`, [n, p.filter(x => NEW.includes(x))]);
  }
  await pool.query('insert into settings(id) values(1) on conflict do nothing');
  const { rows: [r] } = await pool.query("select id from roles where name='administrador'");
  await pool.query('insert into users(name,email,password_hash,role_id) values($1,$2,$3,$4) on conflict(email) do nothing',
    ['Administrador', 'admin@demo.com', await bcrypt.hash('admin123', 10), r.id]);
  // migra registros de la v1 una sola vez
  const { rows: [c] } = await pool.query('select count(*)::int n from events');
  if (!c.n) {
    const { rows } = await pool.query("select user_id,check_in,check_out,to_char(work_date,'YYYY-MM-DD') d from records order by check_in");
    for (const x of rows) {
      await addEvent(pool, { user_id: x.user_id, type: 'jornada_inicio', ts: x.check_in, work_date: x.d, source: 'migrado' });
      if (x.check_out) await addEvent(pool, { user_id: x.user_id, type: 'jornada_fin', ts: x.check_out, work_date: x.d, source: 'migrado' });
    }
    if (rows.length) console.log('Registros v1 migrados:', rows.length);
  }
  // quien no tenga fecha de ingreso: primer registro, o hoy (asi no se le marcan inasistencias previas)
  await pool.query('update users u set hire_date=coalesce((select min(work_date) from events where user_id=u.id), current_date) where hire_date is null');
  console.log('Listo. Login: admin@demo.com / admin123 (cambiala)');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
