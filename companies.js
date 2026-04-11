// routes/companies.js
'use strict';
const router = require('express').Router();
const { query, transaction } = require('../utils/db');
const { authenticate } = require('../middleware/auth');

router.get('/', authenticate, async (req, res, next) => {
  try {
    const r = await query(
      `SELECT c.*, s.plan, s.expires_at AS sub_expires
       FROM companies c
       LEFT JOIN subscriptions s ON s.user_id=c.user_id AND s.status='active'
       WHERE c.user_id=$1 ORDER BY c.created_at`,
      [req.user.id]
    );
    res.json({ data: r.rows });
  } catch (err) { next(err); }
});

router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const r = await query('SELECT * FROM companies WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

router.post('/', authenticate, async (req, res, next) => {
  try {
    const { name, legal_name, gstin, pan, state_code, state_name, address, city, pincode, phone, email, financial_year = '04', currency = 'INR', inv_prefix = 'INV', bank_name, bank_account, bank_ifsc, upi_id, gst_scheme = 'regular' } = req.body;
    if (!name) return res.status(400).json({ error: 'Company name required' });

    const result = await transaction(async (client) => {
      const co = await client.query(
        `INSERT INTO companies (user_id,name,legal_name,gstin,pan,state_code,state_name,address,city,pincode,phone,email,financial_year,currency,inv_prefix,bank_name,bank_account,bank_ifsc,upi_id,gst_scheme)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
        [req.user.id,name,legal_name,gstin?.toUpperCase(),pan,state_code,state_name,address,city,pincode,phone,email,financial_year,currency,inv_prefix,bank_name,bank_account,bank_ifsc,upi_id,gst_scheme]
      );
      const company = co.rows[0];

      // Seed default ledgers
      await seedDefaultLedgers(client, company.id);

      // Seed default godown
      await client.query(
        `INSERT INTO godowns (company_id, name, description) VALUES ($1,'Main Store','Default Godown')`,
        [company.id]
      );

      return company;
    });

    res.status(201).json({ data: result });
  } catch (err) { next(err); }
});

router.put('/:id', authenticate, async (req, res, next) => {
  try {
    const { name, legal_name, gstin, pan, state_code, state_name, address, city, pincode, phone, email, financial_year, currency, inv_prefix, bank_name, bank_account, bank_ifsc, upi_id, gst_scheme, settings } = req.body;
    const r = await query(
      `UPDATE companies SET name=$1,legal_name=$2,gstin=$3,pan=$4,state_code=$5,state_name=$6,address=$7,city=$8,pincode=$9,phone=$10,email=$11,financial_year=$12,currency=$13,inv_prefix=$14,bank_name=$15,bank_account=$16,bank_ifsc=$17,upi_id=$18,gst_scheme=$19,settings=$20,updated_at=NOW()
       WHERE id=$21 AND user_id=$22 RETURNING *`,
      [name,legal_name,gstin?.toUpperCase(),pan,state_code,state_name,address,city,pincode,phone,email,financial_year,currency,inv_prefix,bank_name,bank_account,bank_ifsc,upi_id,gst_scheme,JSON.stringify(settings||{}),req.params.id,req.user.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ data: r.rows[0] });
  } catch (err) { next(err); }
});

// ── Seed default chart of accounts ───────────────────────────
async function seedDefaultLedgers(client, companyId) {
  const defaults = [
    // Assets
    { name: 'Cash in Hand',       group_name: 'Cash in Hand',       type: 'asset',     is_system: true },
    { name: 'Bank Account',       group_name: 'Bank Accounts',      type: 'asset',     is_system: true },
    { name: 'Sundry Debtors',     group_name: 'Sundry Debtors',     type: 'asset',     is_system: true },
    { name: 'Input CGST',         group_name: 'Duties & Taxes',     type: 'asset',     is_system: true },
    { name: 'Input SGST',         group_name: 'Duties & Taxes',     type: 'asset',     is_system: true },
    { name: 'Input IGST',         group_name: 'Duties & Taxes',     type: 'asset',     is_system: true },
    { name: 'TDS Receivable',     group_name: 'Loans & Advances',   type: 'asset',     is_system: true },
    // Liabilities
    { name: 'Sundry Creditors',   group_name: 'Sundry Creditors',   type: 'liability', is_system: true },
    { name: 'Output CGST',        group_name: 'Duties & Taxes',     type: 'liability', is_system: true },
    { name: 'Output SGST',        group_name: 'Duties & Taxes',     type: 'liability', is_system: true },
    { name: 'Output IGST',        group_name: 'Duties & Taxes',     type: 'liability', is_system: true },
    { name: 'Capital Account',    group_name: 'Capital Account',    type: 'equity',    is_system: true },
    // Income
    { name: 'Sales Account',      group_name: 'Sales Accounts',     type: 'income',    is_system: true },
    { name: 'Other Income',       group_name: 'Indirect Income',    type: 'income',    is_system: false },
    // Expenses
    { name: 'Purchase Account',   group_name: 'Purchase Accounts',  type: 'expense',   is_system: true },
    { name: 'Salary & Wages',     group_name: 'Indirect Expenses',  type: 'expense',   is_system: false },
    { name: 'Rent',               group_name: 'Indirect Expenses',  type: 'expense',   is_system: false },
    { name: 'Bank Charges',       group_name: 'Indirect Expenses',  type: 'expense',   is_system: false },
    { name: 'Freight & Cartage',  group_name: 'Direct Expenses',    type: 'expense',   is_system: false },
  ];

  for (const l of defaults) {
    await client.query(
      `INSERT INTO ledgers (company_id,name,group_name,type,is_system) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [companyId, l.name, l.group_name, l.type, l.is_system]
    );
  }
}

module.exports = router;
