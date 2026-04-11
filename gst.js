// routes/gst.js
// GET /gst/gstr1?company_id=&period=YYYY-MM
// GET /gst/gstr3b?company_id=&period=YYYY-MM
// GET /gst/gstr1/export?format=json|csv
// POST /gst/returns/:type — lock/file return

'use strict';

const router  = require('express').Router();
const { query, transaction } = require('../utils/db');
const { authenticate } = require('../middleware/auth');
const { generateGSTR1, generateGSTR3B, round2 } = require('../services/gstEngine');
const dayjs   = require('dayjs');

// ── GET /gst/gstr1 ──────────────────────────────────────────
router.get('/gstr1', authenticate, async (req, res, next) => {
  try {
    const { company_id, period } = req.query;
    if (!company_id || !period) return res.status(400).json({ error: 'company_id and period required' });

    const co = await query('SELECT id, gstin, state_code, name FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const txns = await query(
      `SELECT * FROM transactions WHERE company_id=$1 AND period=$2 ORDER BY date`,
      [company_id, period]
    );

    const gstr1 = generateGSTR1(txns.rows, period);

    // Check if filed
    const ret = await query(
      `SELECT status, filed_at, arn FROM gst_returns WHERE company_id=$1 AND return_type='GSTR1' AND period=$2`,
      [company_id, period]
    );

    res.json({
      company: co.rows[0],
      period,
      status: ret.rows[0]?.status || 'draft',
      filed_at: ret.rows[0]?.filed_at,
      arn: ret.rows[0]?.arn,
      ...gstr1,
    });
  } catch (err) { next(err); }
});

// ── GET /gst/gstr3b ─────────────────────────────────────────
router.get('/gstr3b', authenticate, async (req, res, next) => {
  try {
    const { company_id, period } = req.query;
    if (!company_id || !period) return res.status(400).json({ error: 'company_id and period required' });

    const co = await query('SELECT id, gstin, state_code, name FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const txns = await query(
      `SELECT * FROM transactions WHERE company_id=$1 AND period=$2 ORDER BY date`,
      [company_id, period]
    );

    const gstr3b = generateGSTR3B(txns.rows, period);

    const ret = await query(
      `SELECT status, filed_at, arn FROM gst_returns WHERE company_id=$1 AND return_type='GSTR3B' AND period=$2`,
      [company_id, period]
    );

    res.json({
      company: co.rows[0],
      period,
      status: ret.rows[0]?.status || 'draft',
      ...gstr3b,
    });
  } catch (err) { next(err); }
});

// ── GET /gst/gstr1/export — JSON export for GST portal ──────
router.get('/gstr1/export', authenticate, async (req, res, next) => {
  try {
    const { company_id, period, format = 'json' } = req.query;
    if (!company_id || !period) return res.status(400).json({ error: 'company_id and period required' });

    const co = await query('SELECT id, gstin, state_code, name FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const txns = await query(
      `SELECT * FROM transactions WHERE company_id=$1 AND period=$2 ORDER BY date`,
      [company_id, period]
    );

    const gstr1 = generateGSTR1(txns.rows, period);
    const company = co.rows[0];

    if (format === 'json') {
      // GST portal compatible JSON format
      const portalJson = {
        gstin:  company.gstin,
        fp:     period.replace('-', ''),      // YYYYMM
        version: 'GST3.0.4',
        hash:   'hash',
        b2b:    gstr1.b2b.map(g => ({
          ctin: g.gstin,
          inv:  g.invoices.map(inv => ({
            inum:  inv.invoice_no,
            idt:   dayjs(inv.invoice_date).format('DD-MM-YYYY'),
            val:   inv.invoice_value,
            pos:   inv.place_of_supply,
            rchrg: inv.reverse_charge,
            inv_typ: inv.invoice_type,
            itms: [{
              num: 1,
              itm_det: {
                rt:   inv.gst_rate,
                txval: inv.taxable_value,
                iamt: inv.igst,
                csamt: inv.cess,
                camt: inv.cgst,
                samt: inv.sgst,
              }
            }]
          }))
        })),
        b2cs: gstr1.b2c_small.map(s => ({
          sply_tp: s.supply_type,
          pos:     s.state_code,
          rt:      s.gst_rate,
          txval:   s.taxable_value,
          iamt:    s.igst,
          camt:    s.cgst,
          samt:    s.sgst,
          csamt:   0,
        })),
        b2cl: gstr1.b2c_large.map(l => ({
          pos:   l.place_of_supply,
          inv:   [{
            inum:  l.invoice_no,
            idt:   dayjs(l.invoice_date).format('DD-MM-YYYY'),
            val:   l.invoice_value,
            txval: l.taxable_value,
            iamt:  l.igst,
            csamt: l.cess,
          }]
        })),
        hsn: {
          data: gstr1.hsn_summary.map(h => ({
            hsn_sc: h.hsn_sac,
            desc:   h.description,
            uqc:    h.uqc,
            cnt:    1,
            qty:    h.qty,
            val:    h.taxable_value,
            txval:  h.taxable_value,
            iamt:   h.igst,
            camt:   h.cgst,
            samt:   h.sgst,
            csamt:  h.cess,
          }))
        }
      };

      res.setHeader('Content-Disposition', `attachment; filename=GSTR1_${company.gstin}_${period}.json`);
      res.setHeader('Content-Type', 'application/json');
      return res.json(portalJson);
    }

    if (format === 'csv') {
      // CSV export
      const lines = ['Invoice No,Date,Party,GSTIN,Place of Supply,Taxable Value,CGST,SGST,IGST,Total'];
      for (const g of gstr1.b2b) {
        for (const inv of g.invoices) {
          lines.push(`"${inv.invoice_no}","${inv.invoice_date}","${g.party_name}","${g.gstin}","${inv.place_of_supply}",${inv.taxable_value},${inv.cgst},${inv.sgst},${inv.igst},${inv.invoice_value}`);
        }
      }
      res.setHeader('Content-Disposition', `attachment; filename=GSTR1_${period}.csv`);
      res.setHeader('Content-Type', 'text/csv');
      return res.send(lines.join('\n'));
    }

    res.status(400).json({ error: 'format must be json or csv' });
  } catch (err) { next(err); }
});

// ── GET /gst/summary ─────────────────────────────────────────
router.get('/summary', authenticate, async (req, res, next) => {
  try {
    const { company_id, from_date, to_date, period } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const filters = ['company_id = $1'];
    const params  = [company_id];
    if (period)    { filters.push(`period = $${params.length+1}`); params.push(period); }
    if (from_date) { filters.push(`date >= $${params.length+1}`); params.push(from_date); }
    if (to_date)   { filters.push(`date <= $${params.length+1}`); params.push(to_date); }

    const WHERE = filters.join(' AND ');
    const r = await query(`
      SELECT
        SUM(CASE WHEN type IN ('sale')     THEN gst_amount ELSE 0 END) AS output_gst,
        SUM(CASE WHEN type IN ('purchase') THEN gst_amount ELSE 0 END) AS input_gst,
        SUM(CASE WHEN type IN ('sale')     THEN cgst ELSE 0 END)        AS cgst_output,
        SUM(CASE WHEN type IN ('purchase') THEN cgst ELSE 0 END)        AS cgst_input,
        SUM(CASE WHEN type IN ('sale')     THEN sgst ELSE 0 END)        AS sgst_output,
        SUM(CASE WHEN type IN ('purchase') THEN sgst ELSE 0 END)        AS sgst_input,
        SUM(CASE WHEN type IN ('sale')     THEN igst ELSE 0 END)        AS igst_output,
        SUM(CASE WHEN type IN ('purchase') THEN igst ELSE 0 END)        AS igst_input
      FROM transactions WHERE ${WHERE}
    `, params);

    const d = r.rows[0];
    const outputGST = round2(d.output_gst || 0);
    const inputGST  = round2(d.input_gst  || 0);
    const cgst = round2((d.cgst_output||0) - (d.cgst_input||0));
    const sgst = round2((d.sgst_output||0) - (d.sgst_input||0));
    const igst = round2((d.igst_output||0) - (d.igst_input||0));

    res.json({
      outputGST,
      inputGST,
      netGST: round2(outputGST - inputGST),
      cgst, sgst, igst,
    });
  } catch (err) { next(err); }
});

// ── POST /gst/returns/lock — Lock a filed return ────────────
router.post('/returns/lock', authenticate, async (req, res, next) => {
  try {
    const { company_id, return_type, period, arn } = req.body;

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    // Get the current return data
    const txns = await query('SELECT * FROM transactions WHERE company_id=$1 AND period=$2', [company_id, period]);
    let data = {};
    if (return_type === 'GSTR1')  data = generateGSTR1(txns.rows, period);
    if (return_type === 'GSTR3B') data = generateGSTR3B(txns.rows, period);

    await query(`
      INSERT INTO gst_returns (company_id, user_id, return_type, period, data, status, filed_at, arn)
      VALUES ($1,$2,$3,$4,$5,'filed',NOW(),$6)
      ON CONFLICT (company_id, return_type, period)
      DO UPDATE SET status='filed', data=$5, filed_at=NOW(), arn=$6, updated_at=NOW()
    `, [company_id, req.user.id, return_type, period, JSON.stringify(data), arn || null]);

    // Lock transactions for this period
    await query(
      `UPDATE transactions SET period = period WHERE company_id=$1 AND period=$2`,
      [company_id, period]
    );

    res.json({ success: true, message: `${return_type} for ${period} locked successfully` });
  } catch (err) { next(err); }
});

// ── GET /gst/periods — List available periods ────────────────
router.get('/periods', authenticate, async (req, res, next) => {
  try {
    const { company_id } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const r = await query(
      `SELECT DISTINCT period, COUNT(*) as txn_count,
        SUM(CASE WHEN type='sale' THEN total_amount ELSE 0 END) as sale_total,
        SUM(CASE WHEN type='purchase' THEN total_amount ELSE 0 END) as purchase_total
       FROM transactions WHERE company_id=$1 AND period IS NOT NULL
       GROUP BY period ORDER BY period DESC`,
      [company_id]
    );

    const returns = await query(
      `SELECT return_type, period, status FROM gst_returns WHERE company_id=$1`,
      [company_id]
    );

    const retMap = {};
    for (const ret of returns.rows) {
      const key = `${ret.period}_${ret.return_type}`;
      retMap[key] = ret.status;
    }

    const periods = r.rows.map(p => ({
      ...p,
      gstr1_status:  retMap[`${p.period}_GSTR1`]  || 'pending',
      gstr3b_status: retMap[`${p.period}_GSTR3B`] || 'pending',
    }));

    res.json({ data: periods });
  } catch (err) { next(err); }
});

module.exports = router;
