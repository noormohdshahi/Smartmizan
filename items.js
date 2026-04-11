// routes/items.js
'use strict';
const router = require('express').Router();
const { query } = require('../utils/db');
const { authenticate } = require('../middleware/auth');

router.get('/', authenticate, async (req, res, next) => {
  try {
    const { company_id, type, search, low_stock } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });
    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const conds = ['company_id=$1', 'is_active=TRUE'];
    const params = [company_id];
    if (type)      { conds.push(`type=$${params.length+1}`); params.push(type); }
    if (search)    { conds.push(`name ILIKE $${params.length+1}`); params.push(`%${search}%`); }
    if (low_stock === 'true') { conds.push('current_stock <= reorder_level'); }

    const r = await query(`SELECT * FROM items WHERE ${conds.join(' AND ')} ORDER BY name`, params);
    res.json({ data: r.rows });
  } catch (err) { next(err); }
});

router.post('/', authenticate, async (req, res, next) => {
  try {
    const { company_id, name, type = 'goods', hsn_sac, unit = 'PCS', purchase_rate = 0, sale_rate = 0, mrp = 0, gst_rate = 0, cess_rate = 0, opening_stock = 0, reorder_level = 0, godown_id } = req.body;
    if (!company_id || !name) return res.status(400).json({ error: 'company_id and name required' });
    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const r = await query(
      `INSERT INTO items (company_id,name,type,hsn_sac,unit,purchase_rate,sale_rate,mrp,gst_rate,cess_rate,opening_stock,current_stock,reorder_level,godown_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,$13) RETURNING *`,
      [company_id,name,type,hsn_sac,unit,purchase_rate,sale_rate,mrp,gst_rate,cess_rate,opening_stock,reorder_level,godown_id||null]
    );
    res.status(201).json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

router.put('/:id', authenticate, async (req, res, next) => {
  try {
    const { name, hsn_sac, unit, purchase_rate, sale_rate, mrp, gst_rate, cess_rate, reorder_level } = req.body;
    const r = await query(
      `UPDATE items SET name=$1,hsn_sac=$2,unit=$3,purchase_rate=$4,sale_rate=$5,mrp=$6,gst_rate=$7,cess_rate=$8,reorder_level=$9,updated_at=NOW()
       WHERE id=$10 AND company_id IN (SELECT id FROM companies WHERE user_id=$11) RETURNING *`,
      [name,hsn_sac,unit,purchase_rate,sale_rate,mrp,gst_rate,cess_rate,reorder_level,req.params.id,req.user.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

router.delete('/:id', authenticate, async (req, res, next) => {
  try {
    await query(`UPDATE items SET is_active=FALSE WHERE id=$1 AND company_id IN (SELECT id FROM companies WHERE user_id=$2)`, [req.params.id, req.user.id]);
    res.json({ success: true });
  } catch (err) { next(err); }
});

module.exports = router;
