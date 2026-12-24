// Motor de calculo LFT. Parametros por anio segun la reforma de jornada (verificar con tu area legal/contable):
// [horas semanales maximas, horas extra semanales que se pagan dobles]. Lo que exceda ese tope se paga triple.
const LEY = { 2026: [48, 9], 2027: [46, 9], 2028: [44, 10], 2029: [42, 11], 2030: [40, 12] };
const ley = y => LEY[Math.min(Math.max(y, 2026), 2030)];
const LABEL = { falta_justificada: 'Falta justificada', lactancia: 'Lactancia', vacaciones: 'Vacaciones', incapacidad: 'Incapacidad', ley_silla: 'Pausa Ley Silla' };
const FULL_DAY = ['falta_justificada', 'vacaciones', 'incapacidad']; // justifican el dia completo
const DAYS = ['Domingo', 'Lunes', 'Martes', 'Miercoles', 'Jueves', 'Viernes', 'Sabado'];
const r2 = n => Math.round(n * 100) / 100;
const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const monday = s => addDays(s, -((new Date(s + 'T00:00:00Z').getUTCDay() + 6) % 7));

// ---- horarios (clave 0=domingo ... 6=sabado): { on, start:'HH:MM', end:'HH:MM', meal: minutos de comida }
const toMin = t => { const m = /^(\d{2}):(\d{2})$/.exec(t || ''); return !m || +m[1] > 23 || +m[2] > 59 ? null : +m[1] * 60 + +m[2]; };
const spanMin = s => { const a = toMin(s.start), b = toMin(s.end); return a === null || b === null || a === b ? null : (b - a + 1440) % 1440; };
const netHours = s => { const sp = spanMin(s); return sp === null ? 0 : Math.max(0, (sp - (+s.meal || 0)) / 60); };
function nightMin(s) { const a = toMin(s.start), sp = spanMin(s); let n = 0; for (let k = 0; k < sp; k++) { const m = (a + k) % 1440; if (m >= 1200 || m < 360) n++; } return n; }
// Art. 60-61 LFT: diurna 8 h; nocturna (>= 3.5 h entre 20:00 y 06:00) 7 h; mixta 7.5 h
const dailyMax = s => { const n = nightMin(s) / 60; return n === 0 ? 8 : n >= 3.5 ? 7 : 7.5; };

function validateSchedule(sch, year) {
  const errors = [], warnings = []; let weekly = 0, any = false;
  for (let d = 0; d < 7; d++) {
    const s = sch && sch[d];
    if (!s) { errors.push(`Falta configurar ${DAYS[d]}`); continue; }
    if (!s.on) continue;
    any = true;
    const sp = spanMin(s);
    if (sp === null) { errors.push(`${DAYS[d]}: horario invalido`); continue; }
    const meal = +s.meal || 0;
    if (meal < 0 || meal >= sp) { errors.push(`${DAYS[d]}: tiempo de comida invalido`); continue; }
    const net = (sp - meal) / 60, max = dailyMax(s);
    if (net > max + 1e-9) errors.push(`${DAYS[d]}: ${net.toFixed(2)} h exceden el maximo legal de ${max} h para esa jornada`);
    weekly += net;
  }
  if (!any) errors.push('Selecciona al menos un dia laborable');
  const lim = ley(year)[0];
  if (weekly > lim + 1e-9) errors.push(`La semana suma ${weekly.toFixed(2)} h y el maximo para ${year} es ${lim} h`);
  for (let y = year + 1; y <= 2030; y++) {
    const l = ley(y)[0];
    if (weekly > l + 1e-9) warnings.push(`A partir de ${y} el maximo semanal sera ${l} h: deberas reducir este horario`);
  }
  return { errors, warnings, weekly: r2(weekly) };
}

async function buildReport(pool, users, from, to, st) {
  const tz = st.timezone, maxDay = Number(st.max_ot_day), tol = Number(st.tolerance_min), sch = st.schedule || {};
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const hm = d => fmt.format(new Date(d));
  const f0 = monday(from), t0 = addDays(monday(to), 6), ids = users.map(u => u.id);
  const ev = (await pool.query(
    `select e.user_id,e.type,e.ts,e.source,to_char(e.work_date,'YYYY-MM-DD') d from events e
     where e.user_id=any($1) and e.work_date between $2 and $3
     and not exists(select 1 from events s where s.supersedes_id=e.id) order by e.ts`, [ids, f0, t0])).rows;
  const inc = (await pool.query(
    `select user_id,type,to_char(date_from,'YYYY-MM-DD') a,to_char(date_to,'YYYY-MM-DD') b from incidences
     where voided_at is null and user_id=any($1) and date_from<=$3 and date_to>=$2`, [ids, from, to])).rows;
  const today = (await pool.query('select (now() at time zone $1)::date::text t', [tz])).rows[0].t;
  const out = [];

  for (const u of users) {
    const byDay = {}, off = u.days_off || [];
    ev.filter(e => e.user_id === u.id).forEach(e => (byDay[e.d] = byDay[e.d] || []).push(e));
    for (let w = f0; w <= t0; w = addDays(w, 7)) {
      const [weekLimit, otLimit] = ley(+w.slice(0, 4));
      let ordUsed = 0, extraCum = 0, extraDays = 0; const weekRows = [];
      for (let i = 0; i < 7; i++) {
        const d = addDays(w, i), list = byDay[d] || [], t = {}, dow = (i + 1) % 7;
        const s = sch[dow], scheduled = !!(s && s.on) && !off.includes(dow);
        list.forEach(e => { if (!t[e.type]) t[e.type] = e.ts; });
        // horas trabajadas = suma de tramos (la comida NO se cuenta como tiempo trabajado)
        let acc = 0, cur = null;
        for (const e of list) {
          if (e.type === 'jornada_inicio' || e.type === 'comida_fin') cur = e.ts;
          else if (cur) { acc += (e.ts - cur) / 36e5; cur = null; }
        }
        const hasEnd = !!t.jornada_fin, complete = hasEnd && !cur;
        let ord = 0, dbl = 0, tri = 0;
        if (complete) {
          // ordinarias: hasta las horas programadas ese dia y hasta lo que quede del limite semanal; lo demas es extra
          ord = Math.max(0, Math.min(acc, scheduled ? netHours(s) : 0, weekLimit - ordUsed)); ordUsed += ord;
          const extra = acc - ord;
          dbl = Math.min(extra, Math.max(0, otLimit - extraCum)); tri = extra - dbl; extraCum += extra;
          if (extra > 0) extraDays++;
        }
        if (d < from || d > to) continue;
        const mine = inc.filter(x => x.user_id === u.id && x.a <= d && x.b >= d);
        const full = mine.find(x => FULL_DAY.includes(x.type));
        const row = {
          date: d, user: u.name, user_id: u.id, code: u.employee_code || '',
          inicio: t.jornada_inicio ? hm(t.jornada_inicio) : null, comida_ini: t.comida_inicio ? hm(t.comida_inicio) : null,
          comida_fin: t.comida_fin ? hm(t.comida_fin) : null, fin: t.jornada_fin ? hm(t.jornada_fin) : null,
          worked: complete ? r2(acc) : null, ordinary: r2(ord), extra_double: r2(dbl), extra_triple: r2(tri),
          incidence: mine.map(x => LABEL[x.type]).join(', '), alerts: [], home: list.some(e => e.source === 'qr_home'),
        };
        if (!list.length) {
          if (full) { row.status = LABEL[full.type]; row.color = 'blue'; }
          else if (scheduled && d < today && (!u.hire_date || d >= u.hire_date)) { row.status = 'Inasistencia'; row.color = 'red'; }
          else continue;
        } else {
          if (!scheduled) { row.status = 'Dia de descanso'; row.color = 'blue'; row.alerts.push('Trabajo en dia de descanso'); }
          else {
            const [H, M] = hm(t.jornada_inicio || list[0].ts).split(':').map(Number), late = H * 60 + M > toMin(s.start) + tol;
            row.status = late ? 'Retardo' : 'Cumplimiento'; row.color = late ? 'orange' : 'green';
          }
          if (!hasEnd && d < today) row.alerts.push('Sin salida');
          if (t.comida_inicio && !t.comida_fin) row.alerts.push('Comida sin cierre');
          if (dbl + tri > maxDay + 1e-9) row.alerts.push('Excede horas extra diarias');
        }
        weekRows.push(row); out.push(row);
      }
      if (extraDays > st.max_ot_days_week)
        weekRows.forEach(r => { if (r.extra_double + r.extra_triple > 0) r.alerts.push('Excede dias con horas extra en la semana'); });
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || a.user.localeCompare(b.user));
}
// ---- vacaciones (Art. 76 LFT, reforma 2023): 12,14,16,18,20 dias en los anos 1-5; despues +2 cada 5 anos
const vacDays = k => k < 1 ? 0 : k <= 5 ? 10 + 2 * k : 22 + 2 * Math.floor((k - 6) / 5);
const yearsBetween = (a, b) => {
  const [ay, am, ad] = a.split('-').map(Number), [by, bm, bd] = b.split('-').map(Number);
  let y = by - ay; if (bm < am || (bm === am && bd < ad)) y--; return Math.max(0, y);
};
const addYears = (s, n) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y + n, m - 1, d)).toISOString().slice(0, 10); };
const addMonths = (s, n) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + n, d)).toISOString().slice(0, 10); };
const dayBefore = s => addDays(s, -1);
module.exports = { buildReport, validateSchedule, LEY, ley, LABEL, vacDays, yearsBetween, addYears, addMonths, dayBefore };
