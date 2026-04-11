// routes/parties.js
'use strict';
const router = require('express').Router();
const { query } = require('../utils/db');
const { authenticate } = require('../middleware/auth');

router.get('/', authenticate, async (req, res, next) => {
  try {
    const { company_id, type, search, limit = 100, offset = 0 } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });
    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const conds = ['company_id=$1', 'is_active=TRUE'];
    const params = [company_id];
    if (type)   { conds.push(`type IN ($${params.length+1},'both')`); params.push(type); }
    if (search) { conds.push(`name ILIKE $${params.length+1}`); params.push(`%${search}%`); }

    const r = await query(
      `SELECT * FROM parties WHERE ${conds.join(' AND ')} ORDER BY name LIMIT $${params.length+1} OFFSET $${params.length+2}`,
      [...params, limit, offset]
    );
    res.json({ data: r.rows });
  } catch (err) { next(err); }
});

router.post('/', authenticate, async (req, res, next) => {
  try {
    const { company_id, name, type, gstin, pan, email, phone, address, city, state, state_code, pincode, opening_balance = 0, ob_type = 'Dr', credit_limit = 0, credit_days = 0 } = req.body;
    if (!company_id || !name || !type) return res.status(400).json({ error: 'company_id, name, type required' });
    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const r = await query(
      `INSERT INTO parties (company_id,name,type,gstin,pan,email,phone,address,city,state,state_code,pincode,opening_balance,ob_type,credit_limit,credit_days)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [company_id,name,type,gstin?.toUpperCase(),pan,email,phone,address,city,state,state_code,pincode,opening_balance,ob_type,credit_limit,credit_days]
    );
    res.status(201).json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

router.put('/:id', authenticate, async (req, res, next) => {
  try {
    const { name, gstin, pan, email, phone, address, city, state, state_code, pincode, opening_balance, ob_type, credit_limit, credit_days } = req.body;
    const r = await query(
      `UPDATE parties SET name=$1,gstin=$2,pan=$3,email=$4,phone=$5,address=$6,city=$7,state=$8,state_code=$9,pincode=$10,opening_balance=$11,ob_type=$12,credit_limit=$13,credit_days=$14,updated_at=NOW()
       WHERE id=$15 AND company_id IN (SELECT id FROM companies WHERE user_id=$16) RETURNING *`,
      [name,gstin?.toUpperCase(),pan,email,phone,address,city,state,state_code,pincode,opening_balance,ob_type,credit_limit,credit_days,req.params.id,req.user.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

router.delete('/:id', authenticate, async (req, res, next) => {
  try {
    await query(
      `UPDATE parties SET is_active=FALSE WHERE id=$1 AND company_id IN (SELECT id FROM companies WHERE user_id=$2)`,
      [req.params.id, req.user.id]
    );
    res.json({ success: true });
  } catch (err) { next(err); }
});

// Ledger for a specific party
router.get('/:id/ledger', authenticate, async (req, res, next) => {
  try {
    const { from_date, to_date } = req.query;
    const r = await query(`
      SELECT v.date, v.voucher_type, v.voucher_no, v.narration,
             v.net_amount, v.ref_no,
             CASE WHEN v.voucher_type IN ('sale','debit_note') THEN v.net_amount ELSE 0 END AS debit,
             CASE WHEN v.voucher_type IN ('receipt','credit_note') THEN v.net_amount ELSE 0 END AS credit
      FROM vouchers v
      JOIN companies c ON c.id=v.company_id
      WHERE v.party_id=$1 AND c.user_id=$2 AND v.status='posted'
        ${from_date ? "AND v.date>='"+from_date+"'" : ''}
        ${to_date   ? "AND v.date<='"+to_date+"'"   : ''}
      ORDER BY v.date, v.created_at
    `, [req.params.id, req.user.id]);

    let running = 0;
    const rows = r.rows.map(row => {
      running += parseFloat(row.debit||0) - parseFloat(row.credit||0);
      return { ...row, balance: Math.round(running * 100) / 100 };
    });
    res.json({ data: rows });
  } catch (err) { next(err); }
});

module.exports = router;
