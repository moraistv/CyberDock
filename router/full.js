const express = require('express');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const db = require('../utils/postgres');
const { authenticateToken, requireMaster } = require('../utils/authMiddleware');
const { FullError, statusLabels, transitions, nextAudience, terminal, integer, today, validDate, normalizeRules, earliestDate, attachment } = require('../utils/fullScheduling');

const router = express.Router();
const master = (req) => req.user.role === 'master';
const uuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const route = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (!(error instanceof FullError)) console.error('[Full]', error);
    res.status(error instanceof FullError ? error.status : 500)
      .json({ error: error instanceof FullError ? error.message : 'Não foi possível concluir a operação Full.' });
  }
};

async function transaction(fn) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function requestFor(client, req, lock = false) {
  if (!uuid(req.params.id)) throw new FullError('Agendamento não encontrado.', 404);
  const { rows } = await client.query(
    'SELECT *, scheduled_date::text FROM public.full_requests WHERE id=$1 AND ($2 OR uid=$3)' + (lock ? ' FOR UPDATE' : ''),
    [req.params.id, master(req), req.user.uid],
  );
  if (!rows.length) throw new FullError('Agendamento não encontrado.', 404);
  return rows[0];
}

async function recordEvent(client, request, actor, note = null, audience = nextAudience[request.status]) {
  const { rows: [event] } = await client.query(
    'INSERT INTO public.full_events(request_id,status,actor,note) VALUES ($1,$2,$3,$4) RETURNING id',
    [request.id, request.status, actor, note],
  );
  await client.query(
    `INSERT INTO public.full_notifications(event_id,recipient,email)
     SELECT $1,uid,email FROM public.users WHERE active IS DISTINCT FROM false
       AND (($2 AND role='master') OR ($3 AND uid=$4))`,
    [event.id, audience !== 'client', audience !== 'master', request.uid],
  );
}

async function scheduleDate(client, date, units, excludedId = null, prepared = false) {
  if (!validDate(date)) throw new FullError('Informe uma data válida.');
  const rules = (await client.query('SELECT settings FROM public.full_rules WHERE id FOR UPDATE')).rows[0]?.settings;
  if (!rules) throw new FullError('A CyberDock ainda precisa configurar as regras do agendamento.', 409);
  const minimum = prepared ? today() : earliestDate(rules, units);
  if (date < minimum || (rules.dayType === 'business' && [0, 6].includes(new Date(date + 'T00:00:00Z').getUTCDay()))) {
    throw new FullError(`Escolha uma data compatível com a antecedência mínima de ${minimum}.`);
  }
  const { rows: [capacity] } = await client.query(
    "SELECT COUNT(*)::int AS count FROM public.full_requests WHERE scheduled_date=$1 AND status<>'cancelled' AND id IS DISTINCT FROM $2::uuid",
    [date, excludedId],
  );
  if (capacity.count >= rules.dailyCapacity) throw new FullError('Essa data atingiu a capacidade diária.', 409);
}

async function saveFiles(client, id, files, actor) {
  for (const file of files) {
    await client.query(
      'INSERT INTO public.full_attachments(request_id,kind,filename,content_type,content,actor) VALUES($1,$2,$3,$4,$5,$6)',
      [id, file.kind, file.name, file.type, file.bytes, actor],
    );
  }
}

async function inventory(client, uid) {
  const [{ rows }, { rows: components }] = await Promise.all([
    client.query('SELECT id,sku,descricao,quantidade,is_kit,ativo FROM public.skus WHERE user_id=$1 ORDER BY sku', [uid]),
    client.query(
      `SELECT c.kit_sku_id,c.child_sku_id,c.quantity_per_kit FROM public.sku_kit_components c
       JOIN public.skus s ON s.id=c.kit_sku_id WHERE s.user_id=$1`, [uid]),
  ]);
  const lookup = new Map(rows.map((row) => [row.id, row]));
  const parts = new Map();
  for (const component of components) {
    if (!parts.has(component.kit_sku_id)) parts.set(component.kit_sku_id, []);
    parts.get(component.kit_sku_id).push(component);
  }
  return rows.filter((row) => row.ativo !== false).map((row) => {
    const raw = parts.get(row.id) || [];
    const items = !row.is_kit ? [{ id: row.id, factor: 1 }] : raw.map((part) => ({
      id: part.child_sku_id, factor: part.quantity_per_kit,
    }));
    const limits = items.map(({ id, factor }) => {
      const component = lookup.get(id);
      return component && component.ativo !== false && !component.is_kit && factor > 0
        ? Math.max(0, Math.floor(component.quantidade / factor)) : 0;
    });
    return { id: row.id, sku: row.sku, descricao: row.descricao, available: limits.length ? Math.min(...limits) : 0, items };
  });
}

async function changeStock(client, uid, id, items, cancel = false) {
  for (const item of items) {
    const result = await client.query(
      `UPDATE public.skus SET quantidade=COALESCE(quantidade,0)+$1, updated_at=NOW()
       WHERE id=$2 AND user_id=$3 AND ($4 OR (ativo IS DISTINCT FROM false AND quantidade >= $5))`,
      [cancel ? item.quantity : -item.quantity, item.id, uid, cancel, item.quantity],
    );
    if (!result.rowCount) throw new FullError(cancel ? 'Não foi possível devolver o SKU reservado ao estoque.' :
      'O estoque mudou. Revise as quantidades antes de confirmar.', 409);
    await client.query(
      'INSERT INTO public.stock_movements(sku_id,user_id,movement_type,quantity_change,reason) VALUES($1,$2,$3,$4,$5)',
      [item.id, uid, cancel ? 'entrada' : 'saida', item.quantity, `Full ${id} · ${cancel ? 'cancelamento da reserva' : 'reserva'}`],
    );
  }
}

router.use(authenticateToken);
router.use((req, res, next) => req.user.uid ? next() : res.status(401).json({ error: 'Sessão sem usuário identificado.' }));

router.get('/rules', route(async (_req, res) => {
  const { rows } = await db.query('SELECT settings FROM public.full_rules WHERE id');
  res.json({ rules: rows[0]?.settings || null, today: today() });
}));

router.put('/rules', requireMaster, route(async (req, res) => {
  const rules = normalizeRules(req.body);
  await db.query(
    `INSERT INTO public.full_rules(id,settings) VALUES(true,$1)
     ON CONFLICT(id) DO UPDATE SET settings=EXCLUDED.settings`, [rules],
  );
  res.json({ rules });
}));

router.get('/stock', route(async (req, res) => {
  res.json((await inventory(db, req.user.uid)).map(({ items, ...product }) => product));
}));

router.get('/notifications', route(async (req, res) => {
  const { rows } = await db.query(
    `SELECT n.event_id,n.read_at,e.request_id,e.status,e.created_at
       FROM public.full_notifications n JOIN public.full_events e ON e.id=n.event_id
       WHERE n.recipient=$1 ORDER BY n.event_id DESC LIMIT 50`, [req.user.uid]);
  res.json(rows);
}));

router.get('/notifications/unread', route(async (req, res) => {
  const { rows: [result] } = await db.query(
    'SELECT COUNT(*)::int AS count FROM public.full_notifications WHERE recipient=$1 AND read_at IS NULL', [req.user.uid]);
  res.json(result);
}));

router.patch('/notifications/:id', route(async (req, res) => {
  if (!/^\d{1,18}$/.test(req.params.id)) throw new FullError('Notificação inválida.');
  await db.query('UPDATE public.full_notifications SET read_at=COALESCE(read_at,NOW()) WHERE event_id=$1 AND recipient=$2',
    [req.params.id, req.user.uid]);
  res.sendStatus(204);
}));

router.get('/', route(async (req, res) => {
  const { status, from, to, pending, client } = req.query;
  const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
  const { rows } = await db.query(
    `SELECT r.id,r.uid,r.scheduled_date::text,r.status,r.volumes,r.created_at,
            COALESCE(u.name,u.email) AS client_name, COUNT(*) OVER()::int AS total
       FROM public.full_requests r JOIN public.users u ON u.uid=r.uid
       WHERE ($1 OR r.uid=$2) AND (NOT $1 OR $3='' OR COALESCE(u.name,'') ILIKE '%'||$3||'%' OR u.email ILIKE '%'||$3||'%')
         AND ($4='' OR r.status=$4) AND ($5::date IS NULL OR r.scheduled_date >= $5)
         AND ($6::date IS NULL OR r.scheduled_date <= $6)
         AND (NOT $7 OR r.status NOT IN ('dispatched','cancelled'))
       ORDER BY r.scheduled_date DESC,r.created_at DESC,r.id LIMIT 50 OFFSET $8`,
    [master(req), req.user.uid, typeof client === 'string' ? client.slice(0, 200) : '',
      Object.hasOwn(statusLabels, status ?? '') ? status : '', validDate(from) ? from : null, validDate(to) ? to : null,
      pending === 'true', (page - 1) * 50],
  );
  res.json({ rows, total: rows[0]?.total || 0 });
}));

router.post('/', route(async (req, res) => {
  const { id, scheduledDate, items, labels } = req.body || {};
  if (!uuid(id) || !validDate(scheduledDate) || !Array.isArray(items) || !items.length || items.length > 250) {
    throw new FullError('Informe uma data válida e selecione os produtos.');
  }
  const seen = new Set();
  for (const item of items) {
    if (!integer(item?.id, 1, 2147483647) || !integer(item?.quantity, 1, 1000000) || seen.has(item.id)) {
      throw new FullError('Selecione SKUs distintos com quantidades inteiras e positivas.');
    }
    seen.add(item.id);
  }
  if (master(req)) throw new FullError('Use a conta do cliente para solicitar um agendamento.', 403);
  const pdf = await attachment(labels, 'product_labels');
  await transaction(async (client) => {
    // Serializa confirmações e mudanças das regras enquanto a capacidade é validada.
    await client.query('SELECT id FROM public.full_rules WHERE id FOR UPDATE');
    const existing = (await client.query('SELECT uid FROM public.full_requests WHERE id=$1', [id])).rows[0];
    if (existing) {
      if (existing.uid !== req.user.uid) throw new FullError('Identificador de solicitação indisponível.', 409);
      return;
    }
    await scheduleDate(client, scheduledDate, items.reduce((sum, item) => sum + item.quantity, 0));
    const products = new Map((await inventory(client, req.user.uid)).map((product) => [product.id, product]));
    const parts = new Map();
    const snapshot = items.map(({ id: skuId, quantity }) => {
      const product = products.get(skuId);
      if (!product || quantity > product.available) throw new FullError('Uma quantidade ultrapassa o estoque disponível.', 409);
      for (const part of product.items) parts.set(part.id, (parts.get(part.id) || 0) + part.factor * quantity);
      return { id: skuId, sku: product.sku, descricao: product.descricao, quantity };
    });
    const stock = [...parts].sort(([a], [b]) => a - b).map(([partId, quantity]) => ({ id: partId, quantity }));
    if (stock.some(({ quantity }) => !integer(quantity, 1, 2147483647))) throw new FullError('Quantidade acima do limite do estoque.');
    await changeStock(client, req.user.uid, id, stock);
    await client.query(
      "INSERT INTO public.full_requests(id,uid,scheduled_date,status,items,stock) VALUES($1,$2,$3,'scheduled',$4,$5)",
      [id, req.user.uid, scheduledDate, JSON.stringify(snapshot), JSON.stringify(stock)],
    );
    await client.query('INSERT INTO public.full_stock_holds(request_id,sku_id) SELECT $1,unnest($2::integer[])',
      [id, stock.map((item) => item.id)]);
    await saveFiles(client, id, [pdf], req.user.uid);
    await recordEvent(client, { id, uid: req.user.uid, status: 'scheduled' }, req.user.uid);
  });
  res.status(201).json({ id });
}));

router.get('/:id', route(async (req, res) => {
  const { stock, ...request } = await requestFor(db, req);
  const [files, events] = await Promise.all([
    db.query('SELECT id,kind,filename,content_type,actor,created_at FROM public.full_attachments WHERE request_id=$1 ORDER BY id', [request.id]),
    db.query(
      `SELECT e.status,e.note,e.created_at, COALESCE(u.name,u.email,e.actor) AS actor
       FROM public.full_events e LEFT JOIN public.users u ON u.uid=e.actor WHERE e.request_id=$1 ORDER BY e.id DESC`, [request.id]),
  ]);
  res.json({ ...request, files: files.rows, events: events.rows });
}));

router.get('/:id/files/:fileId', route(async (req, res) => {
  const request = await requestFor(db, req);
  if (!/^\d{1,18}$/.test(req.params.fileId)) throw new FullError('Arquivo não encontrado.', 404);
  const { rows: [file] } = await db.query(
    'SELECT filename,content_type,content FROM public.full_attachments WHERE request_id=$1 AND id=$2', [request.id, req.params.fileId]);
  if (!file) throw new FullError('Arquivo não encontrado.', 404);
  res.set('Cache-Control', 'private, no-store').set('X-Content-Type-Options', 'nosniff')
    .attachment(file.filename).type(file.content_type).send(file.content);
}));

router.patch('/:id', route(async (req, res) => {
  const { action, volumes, photos, documents, code, note, scheduledDate } = req.body || {};
  await transaction(async (client) => {
    const request = await requestFor(client, req, true);
    const { id, uid, status } = request;
    if (terminal(status)) throw new FullError('Este agendamento já foi encerrado.', 409);
    const detail = typeof note === 'string' ? note.trim().slice(0, 1500) : '';
    let next;
    let resume = null;
    let fileList = [];
    let count = request.volumes;
    let dispatchCode = request.dispatch_code;

    if (action === 'reschedule' && (status === 'scheduled' || (master(req) && status === 'awaiting_code'))) {
      if (scheduledDate === request.scheduled_date) return;
      await scheduleDate(client, scheduledDate, request.items.reduce((sum, item) => sum + item.quantity, 0), id, status === 'awaiting_code');
      await client.query('UPDATE public.full_requests SET scheduled_date=$2 WHERE id=$1', [id, scheduledDate]);
      await recordEvent(client, request, req.user.uid, `Data alterada de ${request.scheduled_date} para ${scheduledDate}.`, 'both');
      return;
    }
    if (action === 'correct_documents' && master(req) && ['documents_received', 'finishing'].includes(status)) {
      if (!detail) throw new FullError('Informe o que precisa ser corrigido nos documentos.');
      next = 'awaiting_documents';
    } else if (action === 'cancel' && (master(req) || status === 'scheduled')) {
      if (!detail) throw new FullError('Informe o motivo do cancelamento.');
      await changeStock(client, uid, id, request.stock, true);
      next = 'cancelled';
    } else if (action === 'issue' && master(req) && status !== 'issue') {
      if (!detail) throw new FullError('Informe o motivo da pendência.');
      resume = status;
      next = 'issue';
    } else if (action === 'resume' && master(req) && status === 'issue') {
      next = request.resume_status;
    } else {
      const transition = transitions[status];
      if (!transition || transition[0] !== action || (transition[2] === 'master') !== master(req)) {
        throw new FullError('A ação não está disponível nesta etapa para seu perfil.', 409);
      }
      next = transition[1];
      if (action === 'prepared') {
        if (!integer(volumes, 1, 10000) || !Array.isArray(photos) || photos.length < 1 || photos.length > 3) {
          throw new FullError('Informe o número de volumes e anexe de uma a três fotos.');
        }
        fileList = await Promise.all(photos.map((photo) => attachment(photo, 'photo')));
        count = volumes;
      }
      if (action === 'documents') {
        const kinds = ['volume_labels', 'invoice', 'authorization'];
        fileList = await Promise.all(kinds.map((kind) => attachment(documents?.[kind], kind)));
        if (fileList[0].pages !== count) throw new FullError(`Envie ${count} páginas de etiquetas, uma por volume.`);
      }
      if (action === 'code') {
        if (today() !== request.scheduled_date) throw new FullError('Informe o código no dia agendado para o despacho.');
        if (typeof code !== 'string' || !code.trim() || code.trim().length > 120) throw new FullError('Informe um código de despacho válido.');
        dispatchCode = code.trim();
      }
    }
    if (terminal(next)) await client.query('DELETE FROM public.full_stock_holds WHERE request_id=$1', [id]);
    await saveFiles(client, id, fileList, req.user.uid);
    await client.query('UPDATE public.full_requests SET status=$2,resume_status=$3,volumes=$4,dispatch_code=$5 WHERE id=$1',
      [id, next, resume, count, dispatchCode]);
    await recordEvent(client, { id, uid, status: next }, req.user.uid, detail || null);
  });
  res.sendStatus(204);
}));

async function initializeFull() {
  await db.query(await readFile(join(__dirname, '../migrations/full-scheduling.sql'), 'utf8'));
  const { FULL_EMAIL_FROM, RESEND_API_KEY } = process.env;
  if (FULL_EMAIL_FROM && RESEND_API_KEY) {
    const run = () => deliverEmails(FULL_EMAIL_FROM, RESEND_API_KEY).catch((error) => console.warn('[Full/e-mail]', error.message));
    setInterval(run, 30000).unref();
    void run();
  }
}

async function deliverEmails(from, key) {
  const { rows } = await db.query(
    `WITH pending AS (
       SELECT event_id,recipient FROM public.full_notifications
        WHERE emailed_at IS NULL AND next_attempt <= NOW() AND attempts < 12
        ORDER BY next_attempt LIMIT 10 FOR UPDATE SKIP LOCKED
     )
     UPDATE public.full_notifications n SET next_attempt=NOW()+INTERVAL '30 minutes',attempts=attempts+1
      FROM pending p, public.full_events e WHERE n.event_id=p.event_id AND n.recipient=p.recipient AND e.id=n.event_id
      RETURNING n.event_id,n.recipient,n.email,e.status,e.request_id`);
  for (const row of rows) {
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST', signal: AbortSignal.timeout(10000),
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': `full/${row.event_id}/${row.recipient}` },
        body: JSON.stringify({ from, to: [row.email], subject: `CyberDock Full · ${statusLabels[row.status]}`,
          text: `O agendamento ${row.request_id} está em “${statusLabels[row.status]}”. Abra Agendamento Full no CyberDock para acompanhar a próxima etapa.` }),
      });
      await response.text();
      if (!response.ok) throw new Error(`Provedor retornou HTTP ${response.status}.`);
      await db.query('UPDATE public.full_notifications SET emailed_at=NOW() WHERE event_id=$1 AND recipient=$2', [row.event_id, row.recipient]);
    } catch (error) {
      console.warn('[Full/e-mail]', row.event_id, error.message);
    }
  }
}

module.exports = { router, initializeFull };
