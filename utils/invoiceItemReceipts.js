const { withBillingLock, isValidIsoDate, hojeNoBrasil, moneyCents } = require('./billingSafety');
const db = require('./postgres');

async function refreshInvoiceTotal(client, invoiceId) {
  const { rows } = await client.query(`
    UPDATE public.invoices SET total_amount = (
      SELECT COALESCE(SUM(balance_due), 0)
        FROM public.invoice_item_balances WHERE invoice_id = $1
    ) WHERE id = $1 RETURNING total_amount
  `, [invoiceId]);
  return Number(rows[0].total_amount);
}

const notFound = { status: 404, error: 'Serviço pontual não encontrado.' };
const locked = { status: 409, error: 'A fatura está fechada, paga ou tem cobrança vinculada. Abra a fatura para conferir o saldo antes de alterar o serviço.' };

function validItemId(value) {
  return /^[1-9]\d{0,9}$/.test(String(value)) && Number(value) <= 2147483647;
}

async function lockManualItem(client, id) {
  const invoice = await client.query(`
    SELECT i.id, i.closed_at, i.status, i.asaas_payment_id
      FROM public.invoices i
      JOIN public.invoice_items it ON it.invoice_id = i.id
     WHERE it.id = $1 AND it.type = 'manual'
     FOR UPDATE OF i
  `, [id]);
  if (!invoice.rowCount) return null;
  const item = await client.query(`
    SELECT balance_due, received_amount
      FROM public.invoice_item_balances
     WHERE id = $1 AND type = 'manual'
  `, [id]);
  return item.rowCount ? { ...invoice.rows[0], ...item.rows[0] } : null;
}

const invoiceIsLocked = (item) => item.closed_at || item.status === 'paid' || item.asaas_payment_id;

async function recordItemReceipt(id, body, userId) {
  const { request_id, received_on, amount } = body;
  const cents = moneyCents(amount);
  if (!validItemId(id) || typeof request_id !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(request_id) ||
      typeof received_on !== 'string' || !isValidIsoDate(received_on) || received_on.startsWith('0000') ||
      received_on > hojeNoBrasil() ||
      !/^\d+(?:\.\d{1,2})?$/.test(String(amount)) || !cents || cents > 9999999999) {
    return { status: 400, error: 'Informe uma data de recebimento válida e um valor maior que zero, com até duas casas decimais.' };
  }
  const invoice = await db.query(`
    SELECT i.uid, i.period FROM public.invoice_items it JOIN public.invoices i ON i.id = it.invoice_id
     WHERE it.id = $1 AND it.type = 'manual'
  `, [id]);
  if (!invoice.rowCount) return notFound;

  const { uid, period } = invoice.rows[0];
  return withBillingLock('invoice', `${uid}:${period}`, async (client) => {
    await client.query('BEGIN');
    const item = await lockManualItem(client, id);
    if (!item) return notFound;
    const existing = await client.query(`
      SELECT id, amount, received_on::text, balance_after FROM public.invoice_item_receipts
       WHERE item_id = $1 AND request_id = $2
    `, [id, request_id]);
    if (existing.rowCount) {
      const receipt = existing.rows[0];
      if (moneyCents(receipt.amount) !== cents || receipt.received_on !== received_on) {
        return { status: 409, error: 'Este envio já foi usado com outro valor ou data. Atualize a fatura e confira o histórico.' };
      }
      return { status: 200, receipt };
    }
    if (invoiceIsLocked(item)) return locked;
    const balance = moneyCents(item.balance_due);
    if (cents > balance) return { status: 409, error: 'O valor recebido é maior que o saldo do serviço.' };
    const { rows: [receipt] } = await client.query(`
      INSERT INTO public.invoice_item_receipts (item_id, request_id, received_on, amount, balance_after, recorded_by)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, received_on::text, amount, balance_after
    `, [id, request_id, received_on, cents / 100, (balance - cents) / 100, userId]);
    await refreshInvoiceTotal(client, item.id);
    await client.query('COMMIT');
    return { status: 201, receipt };
  });
}

module.exports = { refreshInvoiceTotal, validItemId, lockManualItem, invoiceIsLocked, recordItemReceipt };
