// routes/vouchers.js
// Full voucher CRUD — sale, purchase, receipt, payment, journal,
// credit_note, debit_note, stock_journal, contra
// Includes double-entry ledger posting + stock update

'use strict';

const router = require('express').Router();
const { body, validationResult } = require('express-validator');
const { query, transaction } = require('../utils/db');
const { authenticate } = require('../middleware/auth');
const { calculateVoucherGST, round2 } = require('../services/gstEngine');
const dayjs = require('dayjs');

// ── Validation rules ─────────────────────────────────────────
const voucherValidator = [
  body('company_id').isUUID(),
  body('date').isDate(),
  body('voucher_type').isIn(['sale','purchase','receipt','payment','journal',
                              'credit_note','debit_note','stock_journal','contra']),
  body('items').optional().isArray(),
  body('ledger_entries').optional().isArray(),
];

// ── POST /vouchers — Create with full double-entry ────────────
router.post('/', authenticate, voucherValidator, async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const {
      company_id, voucher_type, date, party_id, party_name, party_gstin,
      ref_no, ref_date, place_of_supply, reverse_charge = false,
      items = [], ledger_entries = [],
      payment_mode, bank_ref, narration, internal_notes,
    } = req.body;

    // Verify company ownership
    const co = await query(
      'SELECT id, state_code, inv_prefix, inv_counter, gstin FROM companies WHERE id=$1 AND user_id=$2',
      [company_id, req.user.id]
    );
    if (!co.rows.length) return res.status(403).json({ error: 'Company not found' });
    const company = co.rows[0];

    const result = await transaction(async (client) => {

      // ── Auto-generate voucher number ──────────────────────
      const vno = await autoVoucherNumber(client, company_id, voucher_type, company);

      // ── GST calculation for sale/purchase/credit_note/debit_note ─
      let gstData = {
        subtotal: 0, discount_amount: 0, taxable_amount: 0,
        cgst_amount: 0, sgst_amount: 0, igst_amount: 0,
        cess_amount: 0, round_off: 0, net_amount: 0, gst_amount: 0,
        is_igst: false, hsn_summary: [], items: [],
      };

      let processedItems = items;

      if (['sale','purchase','credit_note','debit_note'].includes(voucher_type) && items.length > 0) {
        gstData = calculateVoucherGST(
          { items, place_of_supply: place_of_supply || company.state_code, reverse_charge },
          company.state_code
        );
        processedItems = gstData.items;
      }

      // For payment/receipt — net_amount from ledger_entries sum
      if (['payment','receipt','contra'].includes(voucher_type)) {
        gstData.net_amount = round2(
          ledger_entries.reduce((s, e) => s + (e.side === 'Dr' ? parseFloat(e.amount||0) : 0), 0)
        );
        gstData.subtotal = gstData.net_amount;
        gstData.taxable_amount = gstData.net_amount;
      }

      // For journal — balanced Dr = Cr
      if (voucher_type === 'journal') {
        const totalDr = round2(ledger_entries.filter(e=>e.side==='Dr').reduce((s,e)=>s+parseFloat(e.amount||0),0));
        const totalCr = round2(ledger_entries.filter(e=>e.side==='Cr').reduce((s,e)=>s+parseFloat(e.amount||0),0));
        if (Math.abs(totalDr - totalCr) > 0.01) {
          throw Object.assign(new Error('Journal entry not balanced: Dr ≠ Cr'), { status: 422 });
        }
        gstData.net_amount = totalDr;
      }

      // ── Auto-build ledger entries for sale/purchase ────────
      let finalLedgerEntries = ledger_entries;
      if (['sale','purchase'].includes(voucher_type) && ledger_entries.length === 0) {
        finalLedgerEntries = buildAutoLedgerEntries(voucher_type, gstData, party_name, company);
      }

      // ── Insert voucher ─────────────────────────────────────
      const v = await client.query(`
        INSERT INTO vouchers (
          company_id, user_id, voucher_type, voucher_no, date,
          party_id, party_name, party_gstin, ref_no, ref_date,
          place_of_supply, is_igst, reverse_charge,
          items, ledger_entries,
          subtotal, discount_amount, taxable_amount,
          cgst_amount, sgst_amount, igst_amount, cess_amount,
          total_amount, round_off, net_amount,
          payment_mode, bank_ref, narration, internal_notes,
          status
        ) VALUES (
          $1,$2,$3,$4,$5,
          $6,$7,$8,$9,$10,
          $11,$12,$13,
          $14,$15,
          $16,$17,$18,
          $19,$20,$21,$22,
          $23,$24,$25,
          $26,$27,$28,$29,
          'posted'
        ) RETURNING *
      `, [
        company_id, req.user.id, voucher_type, vno, date,
        party_id || null, party_name, party_gstin,
        ref_no, ref_date || null,
        place_of_supply || company.state_code,
        gstData.is_igst, reverse_charge,
        JSON.stringify(processedItems),
        JSON.stringify(finalLedgerEntries),
        gstData.subtotal, gstData.discount_amount, gstData.taxable_amount,
        gstData.cgst_amount, gstData.sgst_amount, gstData.igst_amount, gstData.cess_amount,
        gstData.net_amount, gstData.round_off, gstData.net_amount,
        payment_mode, bank_ref, narration, internal_notes,
      ]);

      const voucher = v.rows[0];

      // ── Mirror to transactions table for GST reports ────────
      if (['sale','purchase','credit_note','debit_note'].includes(voucher_type)) {
        const period = dayjs(date).format('YYYY-MM');
        // One transaction row per GST rate group
        const rateGroups = groupByGSTRate(processedItems);
        for (const group of rateGroups) {
          await client.query(`
            INSERT INTO transactions (
              voucher_id, company_id, user_id, date, type,
              party_name, gstin, invoice_no, place_of_supply,
              amount, gst_rate, gst_amount, cgst, sgst, igst,
              cess, total_amount, items, hsn_summary,
              is_reverse_charge, period
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
          `, [
            voucher.id, company_id, req.user.id, date, voucher_type,
            party_name, party_gstin, vno,
            place_of_supply || company.state_code,
            group.taxable_amount, group.gst_rate, group.gst_amount,
            group.cgst, group.sgst, group.igst,
            group.cess, group.total,
            JSON.stringify(group.items),
            JSON.stringify(gstData.hsn_summary),
            reverse_charge, period,
          ]);
        }
      }

      // ── Update stock ledger for sale/purchase ──────────────
      if (['sale','purchase','stock_journal'].includes(voucher_type)) {
        for (const item of processedItems) {
          if (!item.item_id) continue;
          const qty_in  = voucher_type === 'purchase' ? parseFloat(item.qty||0) : 0;
          const qty_out = voucher_type === 'sale'     ? parseFloat(item.qty||0) : 0;

          const bal = await client.query(
            'SELECT COALESCE(SUM(qty_in)-SUM(qty_out),0) AS balance FROM stock_ledger WHERE company_id=$1 AND item_id=$2',
            [company_id, item.item_id]
          );
          const newBal = round2(parseFloat(bal.rows[0].balance||0) + qty_in - qty_out);

          await client.query(`
            INSERT INTO stock_ledger (company_id, item_id, godown_id, voucher_id, date, qty_in, qty_out, rate, balance_qty, narration)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          `, [
            company_id, item.item_id, item.godown_id||null, voucher.id, date,
            qty_in, qty_out, item.rate||0, newBal,
            `${voucher_type} ${vno}`,
          ]);

          await client.query(
            'UPDATE items SET current_stock=$1 WHERE id=$2 AND company_id=$3',
            [newBal, item.item_id, company_id]
          );
        }
      }

      // ── Update invoice counter ─────────────────────────────
      if (['sale','credit_note','debit_note'].includes(voucher_type)) {
        await client.query(
          'UPDATE companies SET inv_counter=inv_counter+1 WHERE id=$1',
          [company_id]
        );
      }

      // ── Audit log ──────────────────────────────────────────
      await client.query(`
        INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, new_data)
        VALUES ($1,$2,'create','voucher',$3,$4)
      `, [company_id, req.user.id, voucher.id, JSON.stringify({ voucher_type, voucher_no: vno, net_amount: gstData.net_amount })]);

      return voucher;
    });

    res.status(201).json({ success: true, data: result });
  } catch (err) { next(err); }
});

// ── GET /vouchers — List with filters ────────────────────────
router.get('/', authenticate, async (req, res, next) => {
  try {
    const {
      company_id, voucher_type, from_date, to_date,
      party_id, status = 'posted', search,
      limit = 50, offset = 0,
    } = req.query;

    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const conds  = ['v.company_id=$1', 'v.status=$2'];
    const params = [company_id, status];

    if (voucher_type) { conds.push(`v.voucher_type=$${params.length+1}`); params.push(voucher_type); }
    if (from_date)    { conds.push(`v.date>=$${params.length+1}`);        params.push(from_date); }
    if (to_date)      { conds.push(`v.date<=$${params.length+1}`);        params.push(to_date); }
    if (party_id)     { conds.push(`v.party_id=$${params.length+1}`);     params.push(party_id); }
    if (search)       { conds.push(`(v.voucher_no ILIKE $${params.length+1} OR v.party_name ILIKE $${params.length+1})`); params.push(`%${search}%`); }

    const WHERE = conds.join(' AND ');
    const rows  = await query(
      `SELECT v.*, p.phone as party_phone, p.email as party_email
       FROM vouchers v LEFT JOIN parties p ON p.id=v.party_id
       WHERE ${WHERE} ORDER BY v.date DESC, v.created_at DESC
       LIMIT $${params.length+1} OFFSET $${params.length+2}`,
      [...params, limit, offset]
    );
    const cnt = await query(`SELECT COUNT(*) FROM vouchers v WHERE ${WHERE}`, params);

    res.json({ data: rows.rows, total: parseInt(cnt.rows[0].count), limit: parseInt(limit), offset: parseInt(offset) });
  } catch (err) { next(err); }
});

// ── GET /vouchers/:id ─────────────────────────────────────────
router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const r = await query(`
      SELECT v.*, c.name AS company_name, c.gstin AS company_gstin,
             c.address AS company_address, c.city AS company_city,
             c.state_name, c.phone AS company_phone,
             c.bank_name, c.bank_account, c.bank_ifsc, c.upi_id,
             p.phone AS party_phone, p.email AS party_email,
             p.address AS party_address, p.city AS party_city, p.state AS party_state
      FROM vouchers v
      JOIN companies c ON c.id=v.company_id
      LEFT JOIN parties p ON p.id=v.party_id
      WHERE v.id=$1 AND c.user_id=$2
    `, [req.params.id, req.user.id]);

    if (!r.rows.length) return res.status(404).json({ error: 'Voucher not found' });
    res.json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

// ── PUT /vouchers/:id — Update (cancel + re-create) ──────────
router.put('/:id', authenticate, async (req, res, next) => {
  try {
    const existing = await query(`
      SELECT v.* FROM vouchers v JOIN companies c ON c.id=v.company_id
      WHERE v.id=$1 AND c.user_id=$2 AND v.status='posted'
    `, [req.params.id, req.user.id]);

    if (!existing.rows.length) return res.status(404).json({ error: 'Voucher not found or locked' });

    const v = existing.rows[0];

    // Mark old voucher as amended
    await query(
      "UPDATE vouchers SET status='cancelled', is_amended=TRUE WHERE id=$1",
      [req.params.id]
    );

    // Reverse stock entries
    await query("DELETE FROM stock_ledger WHERE voucher_id=$1", [req.params.id]);

    // Reverse transaction entries
    await query("DELETE FROM transactions WHERE voucher_id=$1", [req.params.id]);

    // Recalculate stock for affected items
    const items = Array.isArray(v.items) ? v.items : JSON.parse(v.items||'[]');
    for (const item of items) {
      if (!item.item_id) continue;
      const bal = await query(
        'SELECT COALESCE(SUM(qty_in)-SUM(qty_out),0) AS balance FROM stock_ledger WHERE company_id=$1 AND item_id=$2',
        [v.company_id, item.item_id]
      );
      await query('UPDATE items SET current_stock=$1 WHERE id=$2', [bal.rows[0].balance, item.item_id]);
    }

    // Create new voucher with same number
    req.body.company_id = v.company_id;
    req.body.original_id = req.params.id;
    // Re-use existing route logic
    req.method = 'POST';
    return router.handle({ ...req, method: 'POST', url: '/' }, res, next);
  } catch (err) { next(err); }
});

// ── DELETE /vouchers/:id — Cancel ────────────────────────────
router.delete('/:id', authenticate, async (req, res, next) => {
  try {
    const r = await query(`
      SELECT v.company_id, v.status, v.voucher_type, v.items
      FROM vouchers v JOIN companies c ON c.id=v.company_id
      WHERE v.id=$1 AND c.user_id=$2
    `, [req.params.id, req.user.id]);

    if (!r.rows.length) return res.status(404).json({ error: 'Voucher not found' });
    if (r.rows[0].status === 'locked') return res.status(403).json({ error: 'Cannot cancel a locked voucher' });

    await transaction(async (client) => {
      await client.query("UPDATE vouchers SET status='cancelled' WHERE id=$1", [req.params.id]);
      await client.query("DELETE FROM transactions WHERE voucher_id=$1", [req.params.id]);
      await client.query("DELETE FROM stock_ledger WHERE voucher_id=$1", [req.params.id]);

      // Recalculate stock
      const items = JSON.parse(r.rows[0].items || '[]');
      for (const item of items) {
        if (!item.item_id) continue;
        const bal = await client.query(
          'SELECT COALESCE(SUM(qty_in)-SUM(qty_out),0) AS b FROM stock_ledger WHERE company_id=$1 AND item_id=$2',
          [r.rows[0].company_id, item.item_id]
        );
        await client.query('UPDATE items SET current_stock=$1 WHERE id=$2', [bal.rows[0].b, item.item_id]);
      }

      await client.query(
        `INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id)
         VALUES ($1,$2,'delete','voucher',$3)`,
        [r.rows[0].company_id, req.user.id, req.params.id]
      );
    });

    res.json({ success: true, message: 'Voucher cancelled' });
  } catch (err) { next(err); }
});

// ── GET /vouchers/daybook — All vouchers for a date ──────────
router.get('/daybook', authenticate, async (req, res, next) => {
  try {
    const { company_id, date } = req.query;
    const co = await query('SELECT id FROM companies WHERE id=$1 AND user_id=$2', [company_id, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const r = await query(
      `SELECT * FROM vouchers WHERE company_id=$1 AND date=$2 AND status='posted' ORDER BY created_at`,
      [company_id, date || dayjs().format('YYYY-MM-DD')]
    );
    res.json({ data: r.rows });
  } catch (err) { next(err); }
});

// ── Helpers ───────────────────────────────────────────────────

async function autoVoucherNumber(client, companyId, voucherType, company) {
  const prefixMap = {
    sale:        company.inv_prefix || 'INV',
    purchase:    'PUR',
    receipt:     'RCP',
    payment:     'PAY',
    journal:     'JNL',
    credit_note: 'CN',
    debit_note:  'DN',
    stock_journal: 'SJ',
    contra:      'CTR',
  };
  const prefix = prefixMap[voucherType] || 'VCH';
  const r = await client.query(
    `SELECT COUNT(*)+1 AS seq FROM vouchers WHERE company_id=$1 AND voucher_type=$2`,
    [companyId, voucherType]
  );
  return `${prefix}-${String(r.rows[0].seq).padStart(4, '0')}`;
}

function buildAutoLedgerEntries(voucherType, gstData, partyName, company) {
  const entries = [];
  if (voucherType === 'sale') {
    entries.push({ side: 'Dr', ledger_name: partyName || 'Sundry Debtors', amount: gstData.net_amount, group_name: 'Sundry Debtors', type: 'asset' });
    entries.push({ side: 'Cr', ledger_name: 'Sales Account', amount: gstData.taxable_amount, group_name: 'Sales Accounts', type: 'income' });
    if (gstData.cgst_amount > 0) entries.push({ side: 'Cr', ledger_name: 'Output CGST', amount: gstData.cgst_amount, group_name: 'Duties & Taxes', type: 'liability' });
    if (gstData.sgst_amount > 0) entries.push({ side: 'Cr', ledger_name: 'Output SGST', amount: gstData.sgst_amount, group_name: 'Duties & Taxes', type: 'liability' });
    if (gstData.igst_amount > 0) entries.push({ side: 'Cr', ledger_name: 'Output IGST', amount: gstData.igst_amount, group_name: 'Duties & Taxes', type: 'liability' });
  } else if (voucherType === 'purchase') {
    entries.push({ side: 'Dr', ledger_name: 'Purchase Account', amount: gstData.taxable_amount, group_name: 'Purchase Accounts', type: 'expense' });
    if (gstData.cgst_amount > 0) entries.push({ side: 'Dr', ledger_name: 'Input CGST', amount: gstData.cgst_amount, group_name: 'Duties & Taxes', type: 'asset' });
    if (gstData.sgst_amount > 0) entries.push({ side: 'Dr', ledger_name: 'Input SGST', amount: gstData.sgst_amount, group_name: 'Duties & Taxes', type: 'asset' });
    if (gstData.igst_amount > 0) entries.push({ side: 'Dr', ledger_name: 'Input IGST', amount: gstData.igst_amount, group_name: 'Duties & Taxes', type: 'asset' });
    entries.push({ side: 'Cr', ledger_name: partyName || 'Sundry Creditors', amount: gstData.net_amount, group_name: 'Sundry Creditors', type: 'liability' });
  }
  return entries;
}

function groupByGSTRate(items) {
  const map = {};
  for (const item of items) {
    const rate = parseFloat(item.gst_rate || 0);
    if (!map[rate]) map[rate] = { gst_rate: rate, taxable_amount: 0, gst_amount: 0, cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0, items: [] };
    map[rate].taxable_amount += parseFloat(item.taxable_amount || item.amount || 0);
    map[rate].cgst           += parseFloat(item.cgst || 0);
    map[rate].sgst           += parseFloat(item.sgst || 0);
    map[rate].igst           += parseFloat(item.igst || 0);
    map[rate].cess           += parseFloat(item.cess_amount || 0);
    map[rate].items.push(item);
  }
  for (const g of Object.values(map)) {
    g.gst_amount = round2(g.cgst + g.sgst + g.igst);
    g.total      = round2(g.taxable_amount + g.gst_amount + g.cess);
    g.taxable_amount = round2(g.taxable_amount);
    g.cgst = round2(g.cgst); g.sgst = round2(g.sgst); g.igst = round2(g.igst); g.cess = round2(g.cess);
  }
  return Object.values(map);
}

module.exports = router;
