const { PDFDocument } = require('pdf-lib');

class FullError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const statusLabels = {
  scheduled: 'Agendado', preparing: 'Em preparação', awaiting_documents: 'Aguardando documentos de envio',
  documents_received: 'Documentação recebida', finishing: 'Em finalização', awaiting_code: 'Aguardando código de despacho',
  ready: 'Pronto para despacho', dispatched: 'Despachado', cancelled: 'Cancelado', issue: 'Pendência operacional',
};
const transitions = {
  scheduled: ['start', 'preparing', 'master'],
  preparing: ['prepared', 'awaiting_documents', 'master'],
  awaiting_documents: ['documents', 'documents_received', 'client'],
  documents_received: ['review', 'finishing', 'master'],
  finishing: ['labelled', 'awaiting_code', 'master'],
  awaiting_code: ['code', 'ready', 'client'],
  ready: ['dispatch', 'dispatched', 'master'],
};
const nextAudience = {
  scheduled: 'master', preparing: 'client', awaiting_documents: 'client', documents_received: 'master',
  finishing: 'client', awaiting_code: 'client', ready: 'master', dispatched: 'client',
  cancelled: 'both', issue: 'both',
};
const terminal = (status) => status === 'cancelled' || status === 'dispatched';
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}

function normalizeRules(body) {
  const { bands, dayType, dailyCapacity } = body || {};
  if (!Array.isArray(bands) || !bands.length || bands.length > 30 ||
      !['business', 'calendar'].includes(dayType) || !integer(dailyCapacity, 1, 10000)) {
    throw new FullError('Configure faixas, tipo de dia e capacidade diária.');
  }
  let previous = 0;
  const normalized = bands.map((band) => {
    const { max, days } = band || {};
    if (!integer(max, previous + 1, 1000000) || !integer(days, 0, 365)) {
      throw new FullError('As faixas precisam ter limites crescentes e antecedência entre 0 e 365 dias.');
    }
    previous = max;
    return { max, days };
  });
  return { bands: normalized, dayType, dailyCapacity };
}

function earliestDate(rules, units, origin = today()) {
  const band = rules.bands.find(({ max }) => units <= max);
  if (!band) throw new FullError('Quantidade acima da maior faixa de agendamento.');
  const date = new Date(origin + 'T00:00:00Z');
  const weekend = () => [0, 6].includes(date.getUTCDay());
  let remaining = band.days;
  while (remaining > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (rules.dayType === 'calendar' || !weekend()) remaining--;
  }
  while (rules.dayType === 'business' && weekend()) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

async function attachment(file, kind) {
  const max = 2 * 1024 * 1024;
  if (typeof file?.data !== 'string' || file.data.length > Math.ceil(max / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(file.data)) throw new FullError('Envie um arquivo de até 2 MB.');
  const bytes = Buffer.from(file.data, 'base64');
  if (!bytes.length || bytes.length > max) throw new FullError('Envie um arquivo de até 2 MB.');
  let type = 'application/pdf';
  let pages;
  if (kind !== 'photo') {
    try {
      if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error();
      pages = (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();
      if (!pages) throw new Error();
    } catch (_) {
      throw new FullError('Envie um PDF válido e sem senha para ' + ({
        product_labels: 'as etiquetas dos produtos', volume_labels: 'as etiquetas dos volumes',
        invoice: 'a nota fiscal', authorization: 'a autorização de entrada',
      }[kind]) + '.');
    }
  } else if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) {
    type = 'image/jpeg';
  } else if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    type = 'image/png';
  } else {
    throw new FullError('As fotos devem estar em JPEG ou PNG.');
  }
  const extension = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg' }[type];
  const name = String(file.name || kind).replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/\.[a-z0-9]+$/i, '').slice(0, 140);
  return { kind, bytes, type, pages, name: (name || kind) + extension };
}

module.exports = { FullError, statusLabels, transitions, nextAudience, terminal, integer, today, validDate, normalizeRules, earliestDate, attachment };
