// routes/inventory.js
// Stock Journal, Consumption→Production, Stock Adjustments

'use strict';

const router = require('express').Router();
const { query, transaction } = require('../utils/db');
const { authenticate } = require('../middleware/auth');
const { round2 } = require('../services/gstEngine');

// ── GET /inventory/stock-summary ────────────────────────────
router.get('/stock-summary', authenticate, async (req, res, next) => {
  try {
    const { company_id, godown_id, as_at } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const filters = ['sl.company_id = $1'];
    const params  = [company_id];
    if (godown_id) { filters.push(`sl.godown_id = $${params.length+1}`); params.push(godown_id); }
    if (as_at)     { filters.push(`sl.date <= $${params.length+1}`); params.push(as_at); }

    const r = await query(`
      SELECT
        i.id, i.name, i.hsn_sac, i.unit,
        i.sale_rate, i.purchase_rate, i.gst_rate, i.reorder_level,
        g.name AS godown_name,
        SUM(sl.qty_in) - SUM(sl.qty_out) AS current_stock,
        SUM(sl.qty_in * sl.rate) / NULLIF(SUM(sl.qty_in),0) AS avg_rate,
        (SUM(sl.qty_in) - SUM(sl.qty_out)) * COALESCE(i.purchase_rate, 0) AS stock_value
      FROM stock_ledger sl
      JOIN items i ON i.id = sl.item_id
      LEFT JOIN godowns g ON g.id = sl.godown_id
      WHERE ${filters.join(' AND ')}
      GROUP BY i.id, i.name, i.hsn_sac, i.unit, i.sale_rate, i.purchase_rate, i.gst_rate, i.reorder_level, g.name
      ORDER BY i.name
    `, params);

    const rows = r.rows.map(row => ({
      ...row,
      current_stock: round2(row.current_stock),
      avg_rate:      round2(row.avg_rate),
      stock_value:   round2(row.stock_value),
      below_reorder: parseFloat(row.current_stock) <= parseFloat(row.reorder_level||0),
    }));

    const totalValue = round2(rows.reduce((a,r) => a + (r.stock_value||0), 0));

    res.json({ data: rows, total_stock_value: totalValue });
  } catch (err) { next(err); }
});

// ── POST /inventory/stock-journal ────────────────────────────
// Covers: manufacture, consumption→production, stock transfer, adjustment
router.post('/stock-journal', authenticate, async (req, res, next) => {
  try {
    const {
      company_id, date, journal_type, narration,
      source_items = [],     // items consumed / transferred out
      dest_items   = [],     // items produced / transferred in
      voucher_no,
    } = req.body;

    if (!company_id) return res.status(400).json({ error: 'company_id required' });
    if (!journal_type) return res.status(400).json({ error: 'journal_type required' });
    if (!['manufacture','consumption','stock_transfer','stock_adjustment','opening_stock'].includes(journal_type)) {
      return res.status(400).json({ error: 'Invalid journal_type' });
    }

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const result = await transaction(async (client) => {
      // Auto-generate voucher number if not provided
      let vno = voucher_no;
      if (!vno) {
        const cnt = await client.query(
          `SELECT COUNT(*)+1 AS seq FROM vouchers WHERE company_id=$1 AND voucher_type='stock_journal'`,
          [company_id]
        );
        vno = `SJ-${String(cnt.rows[0].seq).padStart(4,'0')}`;
      }

      // Create voucher record
      const v = await client.query(`
        INSERT INTO vouchers (company_id, user_id, voucher_type, voucher_no, date, narration, status,
                              subtotal, total_amount, net_amount, items)
        VALUES ($1,$2,'stock_journal',$3,$4,$5,'posted',0,0,0,$6)
        RETURNING id
      `, [
        company_id, req.user.id, vno, date, narration,
        JSON.stringify([...source_items, ...dest_items])
      ]);
      const voucherId = v.rows[0].id;

      // Stock journal entry
      await client.query(`
        INSERT INTO stock_journals (company_id, voucher_id, date, journal_type, narration, source_items, dest_items)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
      `, [
        company_id, voucherId, date, journal_type, narration,
        JSON.stringify(source_items), JSON.stringify(dest_items)
      ]);

      // Process source items (OUT — consumed/transferred)
      for (const item of source_items) {
        await processStockMovement(client, {
          company_id, item_id: item.item_id, godown_id: item.godown_id,
          voucher_id: voucherId, date, qty_out: item.qty, qty_in: 0, rate: item.rate,
          narration: `${journal_type}: ${narration || ''}`
        });
      }

      // Process dest items (IN — produced/received)
      for (const item of dest_items) {
        await processStockMovement(client, {
          company_id, item_id: item.item_id, godown_id: item.godown_id,
          voucher_id: voucherId, date, qty_in: item.qty, qty_out: 0, rate: item.rate,
          narration: `${journal_type}: ${narration || ''}`
        });
      }

      return { voucher_id: voucherId, voucher_no: vno };
    });

    res.status(201).json({ success: true, data: result });
  } catch (err) { next(err); }
});

// ── GET /inventory/stock-ledger/:itemId ──────────────────────
router.get('/stock-ledger/:itemId', authenticate, async (req, res, next) => {
  try {
    const { company_id, from_date, to_date } = req.query;
    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const filters = ['sl.company_id=$1', 'sl.item_id=$2'];
    const params  = [company_id, req.params.itemId];
    if (from_date) { filters.push(`sl.date>=$${params.length+1}`); params.push(from_date); }
    if (to_date)   { filters.push(`sl.date<=$${params.length+1}`); params.push(to_date); }

    const r = await query(`
      SELECT sl.*, i.name AS item_name, i.unit, g.name AS godown_name,
             v.voucher_no, v.voucher_type
      FROM stock_ledger sl
      JOIN items i ON i.id = sl.item_id
      LEFT JOIN godowns g ON g.id = sl.godown_id
      LEFT JOIN vouchers v ON v.id = sl.voucher_id
      WHERE ${filters.join(' AND ')}
      ORDER BY sl.date, sl.created_at
    `, params);

    let runningBalance = 0;
    const rows = r.rows.map(row => {
      runningBalance += parseFloat(row.qty_in||0) - parseFloat(row.qty_out||0);
      return { ...row, running_balance: round2(runningBalance) };
    });

    res.json({ data: rows });
  } catch (err) { next(err); }
});

// ── POST /inventory/stock-adjustment ─────────────────────────
router.post('/stock-adjustment', authenticate, async (req, res, next) => {
  try {
    const { company_id, date, item_id, godown_id, qty_actual, narration } = req.body;

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    // Get current stock
    const current = await query(`
      SELECT COALESCE(SUM(qty_in) - SUM(qty_out), 0) AS balance
      FROM stock_ledger WHERE company_id=$1 AND item_id=$2 AND ($3::uuid IS NULL OR godown_id=$3)
    `, [company_id, item_id, godown_id || null]);

    const currentQty = parseFloat(current.rows[0].balance || 0);
    const diff = round2(parseFloat(qty_actual) - currentQty);

    if (Math.abs(diff) < 0.001) {
      return res.json({ success: true, message: 'No adjustment needed', diff: 0 });
    }

    const item = await query('SELECT purchase_rate FROM items WHERE id=$1', [item_id]);
    const rate  = parseFloat(item.rows[0]?.purchase_rate || 0);

    await transaction(async (client) => {
      const cnt = await client.query(
        `SELECT COUNT(*)+1 AS seq FROM vouchers WHERE company_id=$1 AND voucher_type='stock_journal'`,
        [company_id]
      );
      const vno = `SA-${String(cnt.rows[0].seq).padStart(4,'0')}`;

      const v = await client.query(`
        INSERT INTO vouchers (company_id, user_id, voucher_type, voucher_no, date, narration, status, subtotal, total_amount, net_amount)
        VALUES ($1,$2,'stock_journal',$3,$4,$5,'posted',0,0,0) RETURNING id
      `, [company_id, req.user.id, vno, date, narration || 'Stock Adjustment']);

      await processStockMovement(client, {
        company_id, item_id, godown_id, voucher_id: v.rows[0].id, date,
        qty_in:  diff > 0 ? diff : 0,
        qty_out: diff < 0 ? Math.abs(diff) : 0,
        rate, narration: narration || 'Stock Adjustment'
      });

      await client.query(
        `UPDATE items SET current_stock=$1 WHERE id=$2 AND company_id=$3`,
        [parseFloat(qty_actual), item_id, company_id]
      );
    });

    res.json({ success: true, previous_stock: currentQty, new_stock: parseFloat(qty_actual), adjustment: diff });
  } catch (err) { next(err); }
});

// ── Helper: record stock movement ────────────────────────────
async function processStockMovement(client, { company_id, item_id, godown_id, voucher_id, date, qty_in, qty_out, rate, narration }) {
  // Calculate running balance
  const bal = await client.query(`
    SELECT COALESCE(SUM(qty_in) - SUM(qty_out), 0) AS balance
    FROM stock_ledger WHERE company_id=$1 AND item_id=$2
  `, [company_id, item_id]);

  const currentBalance = parseFloat(bal.rows[0].balance || 0);
  const newBalance     = round2(currentBalance + parseFloat(qty_in||0) - parseFloat(qty_out||0));

  await client.query(`
    INSERT INTO stock_ledger (company_id, item_id, godown_id, voucher_id, date, qty_in, qty_out, rate, balance_qty, narration)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
  `, [company_id, item_id, godown_id || null, voucher_id, date,
      round2(qty_in||0), round2(qty_out||0), round2(rate||0), newBalance, narration]);

  // Update item's current stock
  await client.query(
    `UPDATE items SET current_stock = $1 WHERE id = $2`,
    [newBalance, item_id]
  );
}

module.exports = router;
