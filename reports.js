// routes/reports.js
// GET /reports/balance-sheet?company_id=&format=detailed|condensed&as_at=
// GET /reports/profit-loss?company_id=&period=&format=
// GET /reports/trial-balance
// GET /reports/receivables
// GET /reports/payables

'use strict';

const router = require('express').Router();
const { query } = require('../utils/db');
const { authenticate } = require('../middleware/auth');
const { generateBalanceSheet, generateProfitLoss, round2 } = require('../services/gstEngine');

// ── GET /reports/balance-sheet ──────────────────────────────
router.get('/balance-sheet', authenticate, async (req, res, next) => {
  try {
    const { company_id, format = 'detailed', as_at } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id, name, gstin, financial_year FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    // Get all ledger balances from double-entry bookkeeping
    const lb = await query(`
      SELECT
        le->>'ledger_id'   AS ledger_id,
        le->>'ledger_name' AS ledger_name,
        le->>'group_name'  AS group_name,
        le->>'type'        AS type,
        SUM(CASE WHEN (le->>'side')='Dr' THEN (le->>'amount')::NUMERIC ELSE 0 END) AS total_dr,
        SUM(CASE WHEN (le->>'side')='Cr' THEN (le->>'amount')::NUMERIC ELSE 0 END) AS total_cr
      FROM vouchers v,
           jsonb_array_elements(v.ledger_entries) AS le
      WHERE v.company_id = $1
        AND v.status = 'posted'
        ${as_at ? "AND v.date <= $2" : ""}
      GROUP BY le->>'ledger_id', le->>'ledger_name', le->>'group_name', le->>'type'
    `, as_at ? [company_id, as_at] : [company_id]);

    // Also add ledger opening balances
    const openingLedgers = await query(
      `SELECT id AS ledger_id, name AS ledger_name, group_name, type,
              CASE WHEN ob_type='Dr' THEN opening_balance ELSE 0 END AS total_dr,
              CASE WHEN ob_type='Cr' THEN opening_balance ELSE 0 END AS total_cr
       FROM ledgers WHERE company_id=$1 AND opening_balance != 0`,
      [company_id]
    );

    // Merge opening balances with transaction balances
    const allBalances = mergeBalances(lb.rows, openingLedgers.rows);

    const bs = generateBalanceSheet(allBalances, [], as_at || 'current', format);

    res.json({
      company: co.rows[0],
      ...bs,
    });
  } catch (err) { next(err); }
});

// ── GET /reports/profit-loss ────────────────────────────────
router.get('/profit-loss', authenticate, async (req, res, next) => {
  try {
    const { company_id, from_date, to_date, format = 'detailed' } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id, name, financial_year FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const dateFilter = [];
    const params = [company_id];
    if (from_date) { dateFilter.push(`v.date >= $${params.length+1}`); params.push(from_date); }
    if (to_date)   { dateFilter.push(`v.date <= $${params.length+1}`); params.push(to_date); }
    const dateWhere = dateFilter.length ? 'AND ' + dateFilter.join(' AND ') : '';

    const lb = await query(`
      SELECT
        le->>'ledger_name' AS ledger_name,
        le->>'group_name'  AS group_name,
        le->>'type'        AS type,
        SUM(CASE WHEN (le->>'side')='Dr' THEN (le->>'amount')::NUMERIC ELSE 0 END) AS total_dr,
        SUM(CASE WHEN (le->>'side')='Cr' THEN (le->>'amount')::NUMERIC ELSE 0 END) AS total_cr
      FROM vouchers v,
           jsonb_array_elements(v.ledger_entries) AS le
      WHERE v.company_id = $1
        AND v.status = 'posted'
        AND (le->>'type' IN ('income','expense'))
        ${dateWhere}
      GROUP BY le->>'ledger_name', le->>'group_name', le->>'type'
    `, params);

    const period = `${from_date || 'All'} to ${to_date || 'Date'}`;
    const pl = generateProfitLoss(lb.rows, period, format);

    res.json({ company: co.rows[0], ...pl });
  } catch (err) { next(err); }
});

// ── GET /reports/trial-balance ──────────────────────────────
router.get('/trial-balance', authenticate, async (req, res, next) => {
  try {
    const { company_id, as_at } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const dateWhere = as_at ? `AND v.date <= '${as_at}'` : '';

    const r = await query(`
      SELECT
        le->>'ledger_name' AS ledger_name,
        le->>'group_name'  AS group_name,
        le->>'type'        AS type,
        SUM(CASE WHEN (le->>'side')='Dr' THEN (le->>'amount')::NUMERIC ELSE 0 END) AS debit,
        SUM(CASE WHEN (le->>'side')='Cr' THEN (le->>'amount')::NUMERIC ELSE 0 END) AS credit
      FROM vouchers v,
           jsonb_array_elements(v.ledger_entries) AS le
      WHERE v.company_id = $1 AND v.status='posted' ${dateWhere}
      GROUP BY le->>'ledger_name', le->>'group_name', le->>'type'
      ORDER BY le->>'type', le->>'ledger_name'
    `, [company_id]);

    const rows = r.rows.map(row => ({
      ...row,
      debit:   round2(row.debit),
      credit:  round2(row.credit),
      balance: round2(parseFloat(row.debit) - parseFloat(row.credit)),
    }));

    const totals = {
      debit:  round2(rows.reduce((a,r) => a + r.debit, 0)),
      credit: round2(rows.reduce((a,r) => a + r.credit, 0)),
    };

    res.json({ data: rows, totals, balanced: Math.abs(totals.debit - totals.credit) < 0.01 });
  } catch (err) { next(err); }
});

// ── GET /reports/receivables ────────────────────────────────
router.get('/receivables', authenticate, async (req, res, next) => {
  try {
    const { company_id, as_at } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const dateFilter = as_at ? `AND v.date <= '${as_at}'` : '';

    const r = await query(`
      SELECT
        v.party_id, v.party_name,
        p.phone, p.email, p.gstin,
        SUM(CASE WHEN v.voucher_type IN ('sale','debit_note')    THEN v.net_amount ELSE 0 END)
        - SUM(CASE WHEN v.voucher_type IN ('receipt','credit_note') THEN v.net_amount ELSE 0 END) AS balance,
        COUNT(CASE WHEN v.voucher_type='sale' AND v.net_amount > 0 THEN 1 END) AS pending_invoices,
        MAX(CASE WHEN v.voucher_type='sale' THEN v.date END) AS last_invoice_date
      FROM vouchers v
      LEFT JOIN parties p ON p.id = v.party_id
      WHERE v.company_id = $1
        AND v.status = 'posted'
        AND v.voucher_type IN ('sale','receipt','debit_note','credit_note')
        ${dateFilter}
      GROUP BY v.party_id, v.party_name, p.phone, p.email, p.gstin
      HAVING SUM(CASE WHEN v.voucher_type IN ('sale','debit_note') THEN v.net_amount ELSE 0 END)
           - SUM(CASE WHEN v.voucher_type IN ('receipt','credit_note') THEN v.net_amount ELSE 0 END) > 0.01
      ORDER BY balance DESC
    `, [company_id]);

    const total = round2(r.rows.reduce((a, row) => a + parseFloat(row.balance || 0), 0));
    res.json({ data: r.rows.map(row => ({ ...row, balance: round2(row.balance) })), total });
  } catch (err) { next(err); }
});

// ── GET /reports/payables ───────────────────────────────────
router.get('/payables', authenticate, async (req, res, next) => {
  try {
    const { company_id, as_at } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const dateFilter = as_at ? `AND v.date <= '${as_at}'` : '';

    const r = await query(`
      SELECT
        v.party_id, v.party_name,
        p.phone, p.email, p.gstin,
        SUM(CASE WHEN v.voucher_type IN ('purchase','credit_note') THEN v.net_amount ELSE 0 END)
        - SUM(CASE WHEN v.voucher_type IN ('payment','debit_note')  THEN v.net_amount ELSE 0 END) AS balance,
        COUNT(CASE WHEN v.voucher_type='purchase' THEN 1 END) AS purchase_count,
        MAX(CASE WHEN v.voucher_type='purchase' THEN v.date END) AS last_purchase_date
      FROM vouchers v
      LEFT JOIN parties p ON p.id = v.party_id
      WHERE v.company_id = $1
        AND v.status = 'posted'
        AND v.voucher_type IN ('purchase','payment','debit_note','credit_note')
        ${dateFilter}
      GROUP BY v.party_id, v.party_name, p.phone, p.email, p.gstin
      HAVING SUM(CASE WHEN v.voucher_type IN ('purchase','credit_note') THEN v.net_amount ELSE 0 END)
           - SUM(CASE WHEN v.voucher_type IN ('payment','debit_note') THEN v.net_amount ELSE 0 END) > 0.01
      ORDER BY balance DESC
    `, [company_id]);

    const total = round2(r.rows.reduce((a, row) => a + parseFloat(row.balance || 0), 0));
    res.json({ data: r.rows.map(row => ({ ...row, balance: round2(row.balance) })), total });
  } catch (err) { next(err); }
});

// ── GET /reports/gst-summary ────────────────────────────────
router.get('/gst', authenticate, async (req, res, next) => {
  try {
    const { company_id, period, from_date, to_date } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const conds = ['company_id=$1'];
    const params = [company_id];
    if (period)    { conds.push(`period=$${params.length+1}`); params.push(period); }
    if (from_date) { conds.push(`date>=$${params.length+1}`); params.push(from_date); }
    if (to_date)   { conds.push(`date<=$${params.length+1}`); params.push(to_date); }
    const WHERE = conds.join(' AND ');

    const r = await query(`
      SELECT
        SUM(CASE WHEN type='sale'     THEN gst_amount ELSE 0 END) AS "outputGST",
        SUM(CASE WHEN type='purchase' THEN gst_amount ELSE 0 END) AS "inputGST",
        SUM(CASE WHEN type='sale'     THEN cgst ELSE 0 END)        AS cgst_out,
        SUM(CASE WHEN type='purchase' THEN cgst ELSE 0 END)        AS cgst_in,
        SUM(CASE WHEN type='sale'     THEN sgst ELSE 0 END)        AS sgst_out,
        SUM(CASE WHEN type='purchase' THEN sgst ELSE 0 END)        AS sgst_in,
        SUM(CASE WHEN type='sale'     THEN igst ELSE 0 END)        AS igst_out,
        SUM(CASE WHEN type='purchase' THEN igst ELSE 0 END)        AS igst_in
      FROM transactions WHERE ${WHERE}
    `, params);

    const d = r.rows[0];
    const outputGST = round2(d.outputGST || 0);
    const inputGST  = round2(d.inputGST  || 0);

    res.json({
      outputGST,
      inputGST,
      netGST: round2(outputGST - inputGST),
      cgst:   round2((d.cgst_out||0) - (d.cgst_in||0)),
      sgst:   round2((d.sgst_out||0) - (d.sgst_in||0)),
      igst:   round2((d.igst_out||0) - (d.igst_in||0)),
    });
  } catch (err) { next(err); }
});

// ── Helper: merge opening + transaction balances ─────────────
function mergeBalances(txnBalances, openingBalances) {
  const map = {};
  for (const row of openingBalances) {
    const key = row.ledger_id;
    map[key] = { ...row, total_dr: parseFloat(row.total_dr||0), total_cr: parseFloat(row.total_cr||0) };
  }
  for (const row of txnBalances) {
    const key = row.ledger_id;
    if (map[key]) {
      map[key].total_dr += parseFloat(row.total_dr||0);
      map[key].total_cr += parseFloat(row.total_cr||0);
    } else {
      map[key] = { ...row, total_dr: parseFloat(row.total_dr||0), total_cr: parseFloat(row.total_cr||0) };
    }
  }
  return Object.values(map);
}

module.exports = router;
