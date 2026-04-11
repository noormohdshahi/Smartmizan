// routes/transactions.js
// POST /transactions — Create with auto GST split
// GET  /transactions — List with filters
// GET  /transactions/:id — Single
// PUT  /transactions/:id — Update
// DELETE /transactions/:id — Cancel

'use strict';

const router  = require('express').Router();
const { body, query: qv, param, validationResult } = require('express-validator');
const { query, transaction } = require('../utils/db');
const { authenticate, requireCompany } = require('../middleware/auth');
const { calculateVoucherGST, round2 } = require('../services/gstEngine');
const dayjs = require('dayjs');

// ── Validation ──────────────────────────────────────────────
const txnValidator = [
  body('company_id').isUUID(),
  body('date').isDate(),
  body('type').isIn(['sale','purchase','payment','receipt','journal','credit_note','debit_note']),
  body('amount').isNumeric().isFloat({ min: 0 }),
  body('invoice_no').optional().isString().trim(),
  body('gstin').optional().isString().trim(),
  body('place_of_supply').optional().isString().trim(),
  body('gst_rate').optional().isFloat({ min: 0, max: 28 }),
  body('items').optional().isArray(),
];

// ── POST /transactions ──────────────────────────────────────
router.post('/', authenticate, txnValidator, async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const {
      company_id, date, type, party_name, gstin, invoice_no,
      place_of_supply, amount, gst_rate = 0, items = [],
      reverse_charge = false, narration,
    } = req.body;

    // Verify company access
    const co = await query('SELECT id, state_code FROM companies WHERE id = $1 AND user_id = $2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Company not found' });

    const company = co.rows[0];

    // Build voucher data for GST calculation
    const voucherData = {
      items: items.length > 0 ? items : [{
        name: 'Item', qty: 1, rate: amount, gst_rate, amount
      }],
      place_of_supply: place_of_supply || company.state_code,
      reverse_charge,
    };

    const gst = calculateVoucherGST(voucherData, company.state_code);

    // Period for GST filing
    const period = dayjs(date).format('YYYY-MM');

    const result = await query(`
      INSERT INTO transactions (
        company_id, user_id, date, type, party_name, gstin, invoice_no,
        place_of_supply, amount, gst_rate, gst_amount, cgst, sgst, igst,
        cess, total_amount, items, hsn_summary, is_reverse_charge, period
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
      RETURNING *
    `, [
      company_id, req.user.id, date, type, party_name, gstin?.toUpperCase(), invoice_no,
      place_of_supply, amount, gst_rate,
      gst.gst_amount, gst.cgst_amount, gst.sgst_amount, gst.igst_amount,
      gst.cess_amount, gst.net_amount,
      JSON.stringify(gst.items), JSON.stringify(gst.hsn_summary),
      reverse_charge, period,
    ]);

    res.status(201).json({ success: true, data: result.rows[0] });
  } catch (err) { next(err); }
});

// ── GET /transactions ───────────────────────────────────────
router.get('/', authenticate, async (req, res, next) => {
  try {
    const {
      company_id, type, from_date, to_date, period,
      party_name, gstin, limit = 50, offset = 0,
    } = req.query;

    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    // Verify company access
    const co = await query('SELECT id FROM companies WHERE id = $1 AND user_id = $2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const conditions = ['t.company_id = $1'];
    const params = [company_id];
    let pidx = 2;

    if (type) { conditions.push(`t.type = $${pidx++}`); params.push(type); }
    if (from_date) { conditions.push(`t.date >= $${pidx++}`); params.push(from_date); }
    if (to_date)   { conditions.push(`t.date <= $${pidx++}`); params.push(to_date); }
    if (period)    { conditions.push(`t.period = $${pidx++}`); params.push(period); }
    if (party_name) { conditions.push(`t.party_name ILIKE $${pidx++}`); params.push(`%${party_name}%`); }
    if (gstin)     { conditions.push(`t.gstin = $${pidx++}`); params.push(gstin.toUpperCase()); }

    const WHERE = conditions.join(' AND ');
    const rows  = await query(`SELECT * FROM transactions t WHERE ${WHERE} ORDER BY t.date DESC, t.created_at DESC LIMIT $${pidx} OFFSET $${pidx+1}`, [...params, limit, offset]);
    const cnt   = await query(`SELECT COUNT(*) FROM transactions t WHERE ${WHERE}`, params);

    res.json({
      data:   rows.rows,
      total:  parseInt(cnt.rows[0].count),
      limit:  parseInt(limit),
      offset: parseInt(offset),
    });
  } catch (err) { next(err); }
});

// ── GET /transactions/:id ───────────────────────────────────
router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const r = await query(
      `SELECT t.* FROM transactions t
       JOIN companies c ON c.id = t.company_id
       WHERE t.id = $1 AND c.user_id = $2`,
      [req.params.id, req.user.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

// ── GET /transactions/summary/gst ──────────────────────────
router.get('/summary/gst', authenticate, async (req, res, next) => {
  try {
    const { company_id, period, from_date, to_date } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id = $1 AND user_id = $2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    let dateFilter = '';
    const params = [company_id];
    if (period)    { dateFilter += ` AND period = $${params.length+1}`; params.push(period); }
    if (from_date) { dateFilter += ` AND date >= $${params.length+1}`; params.push(from_date); }
    if (to_date)   { dateFilter += ` AND date <= $${params.length+1}`; params.push(to_date); }

    const r = await query(`
      SELECT
        SUM(CASE WHEN type='sale'     THEN gst_amount ELSE 0 END) AS output_gst,
        SUM(CASE WHEN type='purchase' THEN gst_amount ELSE 0 END) AS input_gst,
        SUM(CASE WHEN type='sale'     THEN cgst ELSE 0 END)        AS output_cgst,
        SUM(CASE WHEN type='purchase' THEN cgst ELSE 0 END)        AS input_cgst,
        SUM(CASE WHEN type='sale'     THEN sgst ELSE 0 END)        AS output_sgst,
        SUM(CASE WHEN type='purchase' THEN sgst ELSE 0 END)        AS input_sgst,
        SUM(CASE WHEN type='sale'     THEN igst ELSE 0 END)        AS output_igst,
        SUM(CASE WHEN type='purchase' THEN igst ELSE 0 END)        AS input_igst,
        SUM(CASE WHEN type='sale'     THEN amount ELSE 0 END)      AS total_sales,
        SUM(CASE WHEN type='purchase' THEN amount ELSE 0 END)      AS total_purchases
      FROM transactions
      WHERE company_id = $1 ${dateFilter}
    `, params);

    const d = r.rows[0];
    const outputGST = round2(parseFloat(d.output_gst || 0));
    const inputGST  = round2(parseFloat(d.input_gst  || 0));

    res.json({
      outputGST,
      inputGST,
      netGST:   round2(outputGST - inputGST),
      cgst:     round2(parseFloat(d.output_cgst||0) - parseFloat(d.input_cgst||0)),
      sgst:     round2(parseFloat(d.output_sgst||0) - parseFloat(d.input_sgst||0)),
      igst:     round2(parseFloat(d.output_igst||0) - parseFloat(d.input_igst||0)),
      totalSales:     round2(parseFloat(d.total_sales     || 0)),
      totalPurchases: round2(parseFloat(d.total_purchases || 0)),
    });
  } catch (err) { next(err); }
});

module.exports = router;
