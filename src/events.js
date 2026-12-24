const crypto = require('crypto');
const H = (prev, e) => crypto.createHash('sha256').update([
  prev, e.user_id, e.type, new Date(e.ts).toISOString(), e.work_date, e.source,
  e.supersedes_id || '', e.corrected_by || '', e.reason || ''].join('|')).digest('hex');

// Inserta un evento encadenado por hash al anterior (evidencia de integridad)
async function addEvent(pool, e) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query('select pg_advisory_xact_lock(7001)');
    const p = (await c.query('select hash from events order by id desc limit 1')).rows[0];
    const prev = p ? p.hash : 'GENESIS';
    e.ts = e.ts || new Date(); e.source = e.source || 'qr';
    const r = await c.query(
      `insert into events(user_id,type,ts,work_date,source,device,ip,supersedes_id,corrected_by,reason,prev_hash,hash)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning *`,
      [e.user_id, e.type, e.ts, e.work_date, e.source, e.device || null, e.ip || null, e.supersedes_id || null, e.corrected_by || null, e.reason || null, prev, H(prev, e)]);
    await c.query('commit');
    return r.rows[0];
  } catch (err) { await c.query('rollback'); throw err; } finally { c.release(); }
}

async function verify(pool) {
  const { rows } = await pool.query("select e.*, to_char(work_date,'YYYY-MM-DD') wd from events e order by id");
  let prev = 'GENESIS';
  for (const r of rows) {
    if (r.prev_hash !== prev || r.hash !== H(prev, { ...r, work_date: r.wd })) return { ok: false, checked: rows.length, brokenAt: r.id };
    prev = r.hash;
  }
  return { ok: true, checked: rows.length };
}
module.exports = { addEvent, verify };
