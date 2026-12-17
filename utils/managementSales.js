const db = require('./postgres');

module.exports = function buildManagementSales({ mode, shipped, pending, cancelled }) {
  return async function managementSales(inicio, uid, canal, modalidade) {
    const { rows: [result] } = await db.query(`
      WITH linhas AS (
        SELECT s.marketplace canal, s.id, s.uid, s.account_id, s.account_nickname,
          ${mode} modalidade, s.sale_date, ${shipped} despachado, ${pending} pendente, s.shipping_deadline,
          CASE WHEN s.marketplace = 'ML' THEN array_remove(ARRAY[COALESCE(NULLIF(s.shipping_id,''), NULLIF(s.raw_api_data->>'pack_id',''))], NULL)
               WHEN s.marketplace = 'Shopee' THEN ARRAY(
                 SELECT DISTINCT NULLIF(item->>'package_number','')
                   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.raw_api_data->'package_list') = 'array'
                     THEN s.raw_api_data->'package_list' ELSE '[]'::jsonb END) item
                   WHERE NULLIF(item->>'package_number','') IS NOT NULL)
               WHEN s.marketplace = 'TikTok' THEN ARRAY(
                 SELECT DISTINCT identificador FROM (
                   SELECT NULLIF(item->>'id','') identificador
                     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.raw_api_data->'packages') = 'array'
                       THEN s.raw_api_data->'packages' ELSE '[]'::jsonb END) item
                   UNION ALL
                   SELECT NULLIF(item->>'package_id','')
                     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.raw_api_data->'line_items') = 'array'
                       THEN s.raw_api_data->'line_items' ELSE '[]'::jsonb END) item
                 ) ids WHERE identificador IS NOT NULL)
               ELSE ARRAY[]::text[] END identificadores,
          CASE WHEN s.marketplace = 'ML' THEN s.raw_api_data->'shipping'->'status_history'->>'date_shipped' END data_despacho,
          CASE WHEN s.marketplace = 'TikTok' THEN s.raw_api_data->'payment'->>'total_amount' ELSE s.raw_api_data->>'total_amount' END valor,
          CASE WHEN s.marketplace = 'ML' THEN s.raw_api_data->>'currency_id'
               WHEN s.marketplace = 'Shopee' THEN s.raw_api_data->>'currency'
               WHEN s.marketplace = 'TikTok' THEN s.raw_api_data->'payment'->>'currency' END moeda
        FROM public.unified_sales s
        WHERE s.sale_date >= ($1::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
          AND s.sale_date < (($1::date + interval '1 month') AT TIME ZONE 'America/Sao_Paulo')
          AND ($2 = '' OR s.uid = $2) AND ($3 = '' OR s.marketplace = $3)
          AND NOT ${cancelled}
      ), recorte AS (
        SELECT * FROM linhas WHERE $4 = '' OR modalidade = $4
      ), pedidos AS (
        SELECT canal, uid, account_id, id, MIN(sale_date) venda,
               MAX(account_nickname) apelido, MAX(modalidade) modalidade,
               BOOL_OR(despachado) despachado, BOOL_OR(pendente) pendente, MIN(shipping_deadline) prazo,
               MAX(CASE WHEN data_despacho ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
                 THEN data_despacho::timestamptz END) data_despacho,
               MAX(CASE WHEN moeda = 'BRL' AND valor ~ '^[0-9]{1,12}([.][0-9]{1,6})?$' THEN valor::numeric END) valor
          FROM recorte GROUP BY canal, uid, account_id, id
      ), ids_pacote AS (
        SELECT DISTINCT canal, uid, account_id, id, pacote
          FROM recorte CROSS JOIN LATERAL unnest(identificadores) pacote
      ), pacotes AS (
        SELECT p.canal, p.uid, p.account_id, COALESCE('pacote:' || ids.pacote, 'pedido:' || p.id) chave,
               BOOL_OR(ids.pacote IS NULL) sem_id, MIN(venda) venda, MAX(modalidade) modalidade,
               BOOL_OR(despachado) despachado, BOOL_OR(pendente) pendente, MIN(prazo) prazo,
               MIN(data_despacho) FILTER (WHERE despachado AND data_despacho >= venda) data_despacho
         FROM pedidos p LEFT JOIN ids_pacote ids USING (canal, uid, account_id, id)
        GROUP BY p.canal, p.uid, p.account_id, chave
      )
      SELECT
        (SELECT json_build_object(
          'despachados', COUNT(*) FILTER (WHERE despachado),
          'semId', COUNT(*) FILTER (WHERE despachado AND sem_id),
          'pendentes', COUNT(*) FILTER (WHERE pendente AND NOT despachado),
          'aDespacharHoje', COUNT(*) FILTER (WHERE pendente AND NOT despachado AND (prazo AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date),
          'comData', COUNT(data_despacho),
          'despachadosHoje', COUNT(*) FILTER (WHERE (data_despacho AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date),
          'em24h', COUNT(*) FILTER (WHERE data_despacho <= venda + interval '24 hours')
        ) FROM pacotes) totais,
        (SELECT json_build_object('total', SUM(valor)::float8, 'comValor', COUNT(valor), 'pedidos', COUNT(*)) FROM pedidos) gmv,
        (SELECT COALESCE(json_agg(q ORDER BY dia),'[]') FROM (
          SELECT ((data_despacho AT TIME ZONE 'America/Sao_Paulo')::date)::text dia, COUNT(*) quantidade
            FROM pacotes WHERE data_despacho IS NOT NULL GROUP BY 1
        ) q) despachos,
        (SELECT COALESCE(json_agg(q ORDER BY valor DESC),'[]') FROM (
          SELECT modalidade nome, COUNT(*) FILTER (WHERE despachado) valor, COUNT(*) pedidos
            FROM pacotes GROUP BY 1
        ) q) modalidades,
        (SELECT COALESCE(json_agg(q ORDER BY valor DESC),'[]') FROM (
          SELECT canal nome, COUNT(*) valor FROM pedidos GROUP BY 1
        ) q) canais,
        (SELECT COALESCE(json_agg(q ORDER BY valor DESC),'[]') FROM (
          SELECT canal, COALESCE(MAX(apelido), account_id) nome, COUNT(*) valor
            FROM pedidos GROUP BY canal, uid, account_id ORDER BY valor DESC LIMIT 10
        ) q) contas,
        (SELECT COALESCE(json_agg(q.nome ORDER BY q.nome),'[]') FROM (
          SELECT DISTINCT modalidade nome FROM linhas
        ) q) opcoes
    `, [inicio, uid, canal, modalidade]);
    return result;
  };
};
