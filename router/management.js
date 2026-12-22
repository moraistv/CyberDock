const express = require('express');
const db = require('../utils/postgres');
const { authenticateToken, requireMaster } = require('../utils/authMiddleware');
const { hojeNoBrasil, isValidIsoDate } = require('../utils/billingSafety');
const { managementSales } = require('./sales');
const router = express.Router();

router.use(authenticateToken, requireMaster, (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

const competenciaValida = (value) => typeof value === 'string' &&
  /^20\d{2}-(0[1-9]|1[0-2])$/.test(value);
const date = (value) => typeof value === 'string' && isValidIsoDate(value);
const amount = (value, min = 0, max = 9999999999.99) => typeof value === 'number' &&
  Number.isFinite(value) && value >= min && value <= max &&
  Math.abs(value * 100 - Math.round(value * 100)) < 0.001;
const text = (value) => typeof value === 'string' ? value.trim() : '';
const month = (req) => req.query.mes || hojeNoBrasil().slice(0, 7);
const cadastroId = (value) => Number.isInteger(value) && value > 0 && value <= 2147483647;
const tiposCadastro = new Set(['categoria', 'subcategoria', 'forma', 'banco']);

function handle(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error.constraint === 'gestao_cadastros_nome_unico') {
        return res.status(409).json({ error: 'Já existe um cadastro com esse nome.' });
      }
      console.error('Falha na gestão CyberDock:', error.message);
      res.status(500).json({ error: 'Não foi possível concluir a operação da gestão.' });
    }
  };
}

router.get('/', handle(async (req, res) => {
  const mes = month(req);
  const uid = text(req.query.cliente);
  const canal = text(req.query.canal);
  const modalidade = text(req.query.modalidade);
  if (!competenciaValida(mes) || uid.length > 255 || modalidade.length > 255 ||
      (canal && !['ML', 'Shopee', 'TikTok'].includes(canal))) {
    return res.status(400).json({ error: 'Confira os filtros.' });
  }
  const inicio = mes + '-01';
  const hoje = hojeNoBrasil();
  const [financeiro, composicao, despesas, metas, clientes, vendas, full, coletas] = await Promise.all([
    db.query(`
      WITH meses AS (
        SELECT generate_series($1::date - interval '5 months', $1::date, interval '1 month')::date mes
      ), faturas AS (
        SELECT period, SUM(total_amount + COALESCE(p.received, 0))::float8 receita,
               SUM(total_amount) FILTER (WHERE closed_at IS NULL AND status <> 'paid')::float8 rascunhos,
               COUNT(*) FILTER (WHERE total_amount + COALESCE(p.received, 0) > 0)::int clientes,
               SUM(total_amount) FILTER (WHERE status = 'paid')::float8 quitadas,
               SUM(total_amount) FILTER (WHERE status <> 'paid' AND (closed_at IS NOT NULL OR asaas_payment_id IS NOT NULL))::float8 aberto,
               SUM(total_amount) FILTER (WHERE status <> 'paid' AND due_date < $3::date AND (closed_at IS NOT NULL OR asaas_payment_id IS NOT NULL))::float8 vencido,
               COUNT(*) FILTER (WHERE status <> 'paid' AND total_amount > 0 AND due_date < $3::date AND (closed_at IS NOT NULL OR asaas_payment_id IS NOT NULL))::int inadimplentes
          FROM public.invoices i
          LEFT JOIN LATERAL (
            SELECT SUM(r.amount) received
              FROM public.invoice_items it JOIN public.invoice_item_receipts r ON r.item_id = it.id
             WHERE it.invoice_id = i.id
          ) p ON TRUE
         WHERE period BETWEEN to_char($1::date - interval '5 months','YYYY-MM') AND to_char($1::date,'YYYY-MM')
           AND ($2 = '' OR uid = $2)
         GROUP BY period
      ), despesas AS (
        SELECT competencia, SUM(valor)::float8 total FROM public.gestao_despesas
         WHERE $2 = '' AND competencia BETWEEN ($1::date - interval '5 months') AND $1::date AND cancelado_em IS NULL
         GROUP BY competencia
      ), recebimentos AS (
        SELECT to_char(dia,'YYYY-MM') mes, SUM(valor)::float8 total
          FROM (
            SELECT payment_date dia, total_amount valor FROM public.invoices
             WHERE status = 'paid' AND ($2 = '' OR uid = $2)
            UNION ALL
            SELECT r.received_on, r.amount
              FROM public.invoice_item_receipts r
              JOIN public.invoice_items it ON it.id = r.item_id
              JOIN public.invoices i ON i.id = it.invoice_id
             WHERE $2 = '' OR i.uid = $2
          ) valores
         WHERE dia >= $1::date - interval '5 months' AND dia < $1::date + interval '1 month'
         GROUP BY 1
      )
      SELECT to_char(m.mes,'YYYY-MM') mes, f.receita, f.rascunhos, f.clientes,
             COALESCE(f.quitadas,0) quitadas, COALESCE(f.aberto,0) aberto, COALESCE(f.vencido,0) vencido,
             COALESCE(f.inadimplentes,0) inadimplentes, COALESCE(r.total,0) recebido,
             d.total despesas, g.orcamento::float8 orcamento
        FROM meses m
        LEFT JOIN faturas f ON f.period = to_char(m.mes,'YYYY-MM')
        LEFT JOIN recebimentos r ON r.mes = to_char(m.mes,'YYYY-MM')
        LEFT JOIN despesas d ON d.competencia = m.mes
        LEFT JOIN public.gestao_metas g ON g.competencia = m.mes AND $2 = ''
       ORDER BY m.mes
    `, [inicio, uid, hoje]),
    db.query(`
      SELECT ii.type tipo, CASE WHEN s.type IN ('base_storage','base_storage_50') THEN 'Armazenamento base'
                  WHEN s.type = 'additional_storage' THEN 'Armazenamento adicional'
                  ELSE ii.description END nome,
             COUNT(DISTINCT i.uid)::int clientes, SUM(ii.quantity)::float8 quantidade,
             SUM(ii.total_price)::float8 valor
        FROM public.invoices i JOIN public.invoice_items ii ON ii.invoice_id = i.id
        LEFT JOIN public.services s ON s.id = ii.service_id
       WHERE i.period = $1 AND ($2 = '' OR i.uid = $2)
       GROUP BY 1,2 ORDER BY valor DESC, nome
    `, [mes, uid]),
    db.query(`
      SELECT d.id, d.descricao, COALESCE(c.nome, d.categoria) categoria, d.valor::float8 valor,
             to_char(d.competencia, 'YYYY-MM') competencia, d.vencimento::text, d.pagamento::text,
             d.forma_id, d.banco_id, s.nome subcategoria, f.nome forma, b.nome banco
        FROM public.gestao_despesas d
        LEFT JOIN public.gestao_cadastros c ON c.id = d.categoria_id
        LEFT JOIN public.gestao_cadastros s ON s.id = d.subcategoria_id
        LEFT JOIN public.gestao_cadastros f ON f.id = d.forma_id
        LEFT JOIN public.gestao_cadastros b ON b.id = d.banco_id
       WHERE d.competencia = $1::date AND d.cancelado_em IS NULL AND $2 = ''
       ORDER BY d.id DESC
    `, [inicio, uid]),
    db.query(`
      SELECT orcamento::float8 orcamento, distribuicao::float8 distribuicao,
             saldo::float8 saldo, saldo_data::text, avisos_previos
        FROM public.gestao_metas WHERE competencia = $1::date AND $2 = ''
    `, [inicio, uid]),
    db.query(`
      SELECT u.uid, COALESCE(NULLIF(trim(u.name),''),u.email) nome,
             (i.total_amount + COALESCE((SELECT SUM(r.amount) FROM public.invoice_items it
               JOIN public.invoice_item_receipts r ON r.item_id = it.id WHERE it.invoice_id = i.id), 0))::float8 receita,
             EXISTS (SELECT 1 FROM invoice_items it WHERE it.invoice_id = i.id AND it.type = 'storage' AND it.total_price > 0) armazenamento
        FROM public.users u LEFT JOIN public.invoices i ON i.uid = u.uid AND i.period = $1
       WHERE u.role <> 'master' AND (u.active OR i.id IS NOT NULL)
       ORDER BY nome
    `, [mes]),
    managementSales(inicio, uid, canal, modalidade),
    db.query(`
      WITH finalizados AS (
        SELECT r.id, MIN(ev.created_at) momento, r.items, r.volumes
          FROM public.full_requests r JOIN public.full_events ev ON ev.request_id = r.id
         WHERE ev.status = 'awaiting_documents' AND r.status <> 'cancelled' AND ($2 = '' OR r.uid = $2)
         GROUP BY r.id
      )
      SELECT ((f.momento AT TIME ZONE 'America/Sao_Paulo')::date)::text dia, COUNT(*)::int montagens,
             SUM(f.volumes)::int volumes, SUM(p.pecas)::float8 pecas
        FROM finalizados f
        CROSS JOIN LATERAL (SELECT SUM((item->>'quantity')::int) pecas FROM jsonb_array_elements(f.items) item) p
       WHERE f.momento >= ($1::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
         AND f.momento < (($1::date + interval '1 month') AT TIME ZONE 'America/Sao_Paulo')
       GROUP BY 1 ORDER BY 1
    `, [inicio, uid]),
    db.query(`
      SELECT i.period mes, SUM(ii.quantity)::float8 quantidade, SUM(ii.total_price)::float8 valor
        FROM public.invoices i JOIN public.invoice_items ii ON ii.invoice_id = i.id
        LEFT JOIN public.services s ON s.id = ii.service_id
       WHERE i.period BETWEEN to_char($1::date - interval '5 months','YYYY-MM') AND to_char($1::date,'YYYY-MM')
         AND ($2 = '' OR i.uid = $2) AND (ii.description ~* 'cyber[[:space:]-]*segura' OR s.name ~* 'cyber[[:space:]-]*segura')
       GROUP BY i.period ORDER BY i.period
    `, [inicio, uid]),
  ]);

  res.json({ mes, hoje, financeiro: financeiro.rows, composicao: composicao.rows, despesas: despesas.rows,
    metas: metas.rows[0] || {}, clientes: clientes.rows, vendas, full: full.rows, coletas: coletas.rows });
}));

router.get('/cadastros', handle(async (_req, res) => {
  const { rows } = await db.query(`SELECT id, tipo, nome, categoria_id, ativo
    FROM public.gestao_cadastros ORDER BY ativo DESC, lower(nome), id`);
  res.json(rows);
}));

router.post('/cadastros', handle(async (req, res) => {
  const { tipo, categoria_id = null } = req.body || {};
  const nome = text(req.body?.nome);
  if (!tiposCadastro.has(tipo) || !nome || nome.length > 80 ||
      (tipo === 'subcategoria' ? !cadastroId(categoria_id) : categoria_id !== null)) {
    return res.status(400).json({ error: 'Informe um nome e, para subcategoria, selecione a categoria.' });
  }
  const { rows: [item] } = await db.query(`
    INSERT INTO public.gestao_cadastros (tipo, nome, categoria_id)
    SELECT $1, $2, $3::integer
     WHERE $3::integer IS NULL OR EXISTS (
       SELECT 1 FROM public.gestao_cadastros WHERE id = $3 AND tipo = 'categoria' AND ativo
     ) RETURNING id, tipo, nome, categoria_id, ativo
  `, [tipo, nome, categoria_id]);
  if (!item) return res.status(400).json({ error: 'Selecione uma categoria ativa.' });
  res.status(201).json(item);
}));

router.patch('/cadastros/:id', handle(async (req, res) => {
  const id = Number(req.params.id);
  const { ativo } = req.body || {};
  const nome = text(req.body?.nome);
  if (!cadastroId(id) || !nome || nome.length > 80 || typeof ativo !== 'boolean') {
    return res.status(400).json({ error: 'Informe o nome e a situação do cadastro.' });
  }
  const { rows: [item] } = await db.query(`
    UPDATE public.gestao_cadastros SET nome = $2, ativo = $3 WHERE id = $1
    RETURNING id, tipo, nome, categoria_id, ativo
  `, [id, nome, ativo]);
  if (!item) return res.status(404).json({ error: 'Cadastro não encontrado.' });
  res.json(item);
}));

router.post('/despesas', handle(async (req, res) => {
  const { mes, valor, vencimento, pagamento, categoria_id = null, subcategoria_id = null,
    forma_id = null, banco_id = null } = req.body || {};
  const descricao = text(req.body?.descricao);
  const categoriaLegada = text(req.body?.categoria);
  const categoriaValida = categoria_id === null
    ? categoriaLegada && categoriaLegada.length <= 80 && subcategoria_id === null
    : cadastroId(categoria_id);
  if (!competenciaValida(mes) || !descricao || descricao.length > 180 || !categoriaValida ||
      [subcategoria_id, forma_id, banco_id].some((id) => id !== null && !cadastroId(id)) ||
      !amount(valor, 0.01) || (vencimento && !date(vencimento)) ||
      (pagamento && (!date(pagamento) || pagamento > hojeNoBrasil()))) {
    return res.status(400).json({ error: 'Preencha descrição, categoria, valor e datas válidas.' });
  }
  const result = await db.query(`
    INSERT INTO public.gestao_despesas (competencia, descricao, categoria, valor, vencimento, pagamento, criado_por,
                                      categoria_id, subcategoria_id, forma_id, banco_id)
    SELECT $1, $2, COALESCE(c.nome, $11), $3, $4, $5, $6, c.id, $8, $9, $10
      FROM (VALUES ($7::integer)) AS entrada(categoria_id)
      LEFT JOIN public.gestao_cadastros c ON c.id = entrada.categoria_id AND c.tipo = 'categoria' AND c.ativo
     WHERE (entrada.categoria_id IS NULL OR c.id IS NOT NULL)
       AND ($8::integer IS NULL OR EXISTS (SELECT 1 FROM public.gestao_cadastros
            WHERE id = $8 AND tipo = 'subcategoria' AND categoria_id = c.id AND ativo))
       AND ($9::integer IS NULL OR EXISTS (SELECT 1 FROM public.gestao_cadastros WHERE id = $9 AND tipo = 'forma' AND ativo))
       AND ($10::integer IS NULL OR EXISTS (SELECT 1 FROM public.gestao_cadastros WHERE id = $10 AND tipo = 'banco' AND ativo))
    RETURNING id
  `, [mes + '-01', descricao, valor, vencimento || null, pagamento || null, req.user.uid,
    categoria_id, subcategoria_id, forma_id, banco_id, categoriaLegada]);
  if (!result.rowCount) return res.status(400).json({ error: 'Confira se os cadastros estão ativos e se a subcategoria pertence à categoria.' });
  res.status(201).json(result.rows[0]);
}));

router.patch('/despesas/:id', handle(async (req, res) => {
  if (!/^[1-9]\d{0,9}$/.test(req.params.id) || Number(req.params.id) > 2147483647) {
    return res.status(400).json({ error: 'Identificador inválido.' });
  }
  const { acao, pagamento, forma_id, banco_id } = req.body || {};
  let result;
  if (acao === 'cancelar') {
    result = await db.query(`
      UPDATE public.gestao_despesas SET cancelado_em = now(), cancelado_por = $2
       WHERE id = $1 AND cancelado_em IS NULL
    `, [req.params.id, req.user.uid]);
  } else if (acao === 'pagar' && date(pagamento) && pagamento <= hojeNoBrasil() &&
             [forma_id, banco_id].every((id) => id == null || cadastroId(id))) {
    result = await db.query(`
      UPDATE public.gestao_despesas SET pagamento = $2, forma_id = COALESCE($3, forma_id), banco_id = COALESCE($4, banco_id)
       WHERE id = $1 AND cancelado_em IS NULL AND pagamento IS NULL
         AND ($3::integer IS NULL OR $3 = forma_id OR EXISTS (
           SELECT 1 FROM public.gestao_cadastros WHERE id = $3 AND tipo = 'forma' AND ativo))
         AND ($4::integer IS NULL OR $4 = banco_id OR EXISTS (
           SELECT 1 FROM public.gestao_cadastros WHERE id = $4 AND tipo = 'banco' AND ativo))
    `, [req.params.id, pagamento, forma_id ?? null, banco_id ?? null]);
  } else {
    return res.status(400).json({ error: 'Informe uma ação e uma data de pagamento válidas.' });
  }
  if (!result.rowCount) return res.status(409).json({ error: 'A despesa já foi alterada ou está indisponível.' });
  res.status(204).end();
}));

router.put('/metas/:mes', handle(async (req, res) => {
  const { mes } = req.params;
  const { orcamento = null, distribuicao = null, saldo = null, saldo_data = null, avisos_previos = null } = req.body || {};
  if (!competenciaValida(mes) || (orcamento !== null && !amount(orcamento)) ||
      (distribuicao !== null && !amount(distribuicao, 0, 100)) ||
      (saldo !== null && !amount(saldo, -9999999999.99)) ||
      ((saldo === null) !== (saldo_data === null)) ||
      (saldo_data !== null && (!date(saldo_data) || saldo_data > hojeNoBrasil() || !saldo_data.startsWith(mes))) ||
      (avisos_previos !== null && (!Number.isInteger(avisos_previos) || avisos_previos < 0 || avisos_previos > 1000000))) {
    return res.status(400).json({ error: 'Confira os valores e informe uma data de saldo dentro da competência.' });
  }
  await db.query(`
    INSERT INTO public.gestao_metas (competencia, orcamento, distribuicao, saldo, saldo_data, avisos_previos, atualizado_por)
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (competencia) DO UPDATE SET orcamento = EXCLUDED.orcamento, distribuicao = EXCLUDED.distribuicao,
      saldo = EXCLUDED.saldo, saldo_data = EXCLUDED.saldo_data, avisos_previos = EXCLUDED.avisos_previos,
      atualizado_por = EXCLUDED.atualizado_por
  `, [mes + '-01', orcamento, distribuicao, saldo, saldo_data, avisos_previos, req.user.uid]);
  res.status(204).end();
}));

module.exports = router;
