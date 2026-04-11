// routes/ledgers.js — Chart of Accounts
'use strict';
const router = require('express').Router();
const { query } = require('../utils/db');
const { authenticate } = require('../middleware/auth');
const { round2 } = require('../services/gstEngine');

router.get('/', authenticate, async (req, res, next) => {
  try {
    const { company_id, type, group_name } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });
    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const conds = ['company_id=$1'];
    const params = [company_id];
    if (type)       { conds.push(`type=$${params.length+1}`);       params.push(type); }
    if (group_name) { conds.push(`group_name=$${params.length+1}`); params.push(group_name); }

    const r = await query(`SELECT * FROM ledgers WHERE ${conds.join(' AND ')} ORDER BY type, group_name, name`, params);
    res.json({ data: r.rows });
  } catch (err) { next(err); }
});

router.post('/', authenticate, async (req, res, next) => {
  try {
    const { company_id, name, group_name, type, code, opening_balance = 0, ob_type = 'Dr', gst_applicable = false, tax_rate = 0, notes } = req.body;
    if (!company_id || !name || !group_name || !type) return res.status(400).json({ error: 'company_id, name, group_name, type required' });
    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const r = await query(
      `INSERT INTO ledgers (company_id,name,group_name,type,code,opening_balance,ob_type,gst_applicable,tax_rate,notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [company_id,name,group_name,type,code,opening_balance,ob_type,gst_applicable,tax_rate,notes]
    );
    res.status(201).json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

router.put('/:id', authenticate, async (req, res, next) => {
  try {
    const { name, group_name, code, opening_balance, ob_type, notes } = req.body;
    const r = await query(
      `UPDATE ledgers SET name=$1,group_name=$2,code=$3,opening_balance=$4,ob_type=$5,notes=$6
       WHERE id=$7 AND company_id IN (SELECT id FROM companies WHERE user_id=$8) AND is_system=FALSE RETURNING *`,
      [name,group_name,code,opening_balance,ob_type,notes,req.params.id,req.user.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found or system ledger' });
    res.json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

// Ledger statement (account history)
router.get('/:id/statement', authenticate, async (req, res, next) => {
  try {
    const { from_date, to_date } = req.query;
    const r = await query(`
      SELECT le->>'ledger_id' AS ledger_id, v.date, v.voucher_no, v.voucher_type,
             v.narration, v.party_name,
             CASE WHEN (le->>'side')='Dr' THEN (le->>'amount')::NUMERIC ELSE 0 END AS debit,
             CASE WHEN (le->>'side')='Cr' THEN (le->>'amount')::NUMERIC ELSE 0 END AS credit
      FROM vouchers v,
           jsonb_array_elements(v.ledger_entries) AS le
      JOIN companies c ON c.id=v.company_id
      WHERE (le->>'ledger_id')=$1 AND c.user_id=$2 AND v.status='posted'
        ${from_date ? "AND v.date>='"+from_date+"'" : ''}
        ${to_date   ? "AND v.date<='"+to_date+"'"   : ''}
      ORDER BY v.date, v.created_at
    `, [req.params.id, req.user.id]);

    let running = 0;
    const rows = r.rows.map(row => {
      running += parseFloat(row.debit||0) - parseFloat(row.credit||0);
      return { ...row, balance: round2(running) };
    });
    res.json({ data: rows, closing_balance: round2(running) });
  } catch (err) { next(err); }
});

module.exports = router;
