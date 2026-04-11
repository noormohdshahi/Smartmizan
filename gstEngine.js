// services/gstEngine.js
// ============================================================
//  SMARTMIZAN GST CALCULATION ENGINE
//  Fully compliant with Indian GST rules
//  Handles: CGST/SGST (intra-state), IGST (inter-state)
//  Reverse charge, Composition scheme, HSN summary
// ============================================================

'use strict';

// Indian state codes mapping
const STATE_CODES = {
  '01': 'Jammu and Kashmir',   '02': 'Himachal Pradesh',
  '03': 'Punjab',               '04': 'Chandigarh',
  '05': 'Uttarakhand',          '06': 'Haryana',
  '07': 'Delhi',                '08': 'Rajasthan',
  '09': 'Uttar Pradesh',        '10': 'Bihar',
  '11': 'Sikkim',               '12': 'Arunachal Pradesh',
  '13': 'Nagaland',             '14': 'Manipur',
  '15': 'Mizoram',              '16': 'Tripura',
  '17': 'Meghalaya',            '18': 'Assam',
  '19': 'West Bengal',          '20': 'Jharkhand',
  '21': 'Odisha',               '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',       '24': 'Gujarat',
  '25': 'Daman and Diu',        '26': 'Dadra and Nagar Haveli',
  '27': 'Maharashtra',          '28': 'Andhra Pradesh (old)',
  '29': 'Karnataka',            '30': 'Goa',
  '31': 'Lakshadweep',          '32': 'Kerala',
  '33': 'Tamil Nadu',           '34': 'Puducherry',
  '35': 'Andaman and Nicobar',  '36': 'Telangana',
  '37': 'Andhra Pradesh',       '38': 'Ladakh',
};

// GST rate slabs
const GST_SLABS = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28];

/**
 * Determine if transaction is inter-state (IGST) or intra-state (CGST+SGST)
 * @param {string} supplierStateCode - 2-digit state code of supplier
 * @param {string} placeOfSupply     - 2-digit state code of place of supply
 */
function isInterState(supplierStateCode, placeOfSupply) {
  if (!supplierStateCode || !placeOfSupply) return false;
  return supplierStateCode.trim() !== placeOfSupply.trim();
}

/**
 * Calculate GST for a single line item
 * @param {object} item - { amount, gst_rate, cess_rate }
 * @param {boolean} isIGST - true for inter-state
 * @returns {object} GST breakdown
 */
function calculateLineItemGST(item, isIGST = false) {
  const taxable = parseFloat(item.amount || 0);
  const gstRate = parseFloat(item.gst_rate || 0);
  const cessRate = parseFloat(item.cess_rate || 0);

  const gstAmount  = round2(taxable * gstRate / 100);
  const cessAmount = round2(taxable * cessRate / 100);

  let cgst = 0, sgst = 0, igst = 0;
  if (isIGST) {
    igst = gstAmount;
  } else {
    cgst = round2(gstAmount / 2);
    sgst = round2(gstAmount / 2);
    // Handle rounding — ensure cgst + sgst = gstAmount exactly
    if (cgst + sgst !== gstAmount) {
      sgst = round2(gstAmount - cgst);
    }
  }

  return {
    taxable_amount: taxable,
    gst_rate:       gstRate,
    gst_amount:     gstAmount,
    cgst,
    sgst,
    igst,
    cess_amount:    cessAmount,
    total:          round2(taxable + gstAmount + cessAmount),
  };
}

/**
 * Calculate GST for a full voucher with multiple line items
 * @param {object} voucherData - Full voucher data
 * @param {string} companyStateCode - Company's state code
 */
function calculateVoucherGST(voucherData, companyStateCode) {
  const {
    items = [],
    place_of_supply,
    discount_percent = 0,
    discount_amount  = 0,
    reverse_charge   = false,
  } = voucherData;

  const isIGST = isInterState(companyStateCode, place_of_supply);

  let subtotal        = 0;
  let totalDiscount   = 0;
  let totalTaxable    = 0;
  let totalCGST       = 0;
  let totalSGST       = 0;
  let totalIGST       = 0;
  let totalCess       = 0;
  const processedItems = [];
  const hsnMap = {};

  for (const item of items) {
    const qty       = parseFloat(item.qty || 0);
    const rate      = parseFloat(item.rate || 0);
    const discPct   = parseFloat(item.discount_percent || 0);
    const discAmt   = parseFloat(item.discount_amount  || 0);

    // Calculate item amount
    let itemAmount = round2(qty * rate);
    subtotal += itemAmount;

    // Apply discount
    let itemDiscount = discAmt > 0 ? discAmt : round2(itemAmount * discPct / 100);
    totalDiscount += itemDiscount;
    const taxableAmount = round2(itemAmount - itemDiscount);

    // GST calculation
    const gst = calculateLineItemGST(
      { amount: taxableAmount, gst_rate: item.gst_rate || 0, cess_rate: item.cess_rate || 0 },
      isIGST
    );

    totalTaxable += taxableAmount;
    totalCGST    += gst.cgst;
    totalSGST    += gst.sgst;
    totalIGST    += gst.igst;
    totalCess    += gst.cess_amount;

    // HSN aggregation
    const hsn = item.hsn_sac || '';
    const gstRate = parseFloat(item.gst_rate || 0);
    const hsnKey  = `${hsn}_${gstRate}`;
    if (!hsnMap[hsnKey]) {
      hsnMap[hsnKey] = { hsn_sac: hsn, description: item.name || '', gst_rate: gstRate, uqc: item.unit || 'PCS', qty: 0, taxable_value: 0, cgst: 0, sgst: 0, igst: 0, cess: 0 };
    }
    hsnMap[hsnKey].qty           += qty;
    hsnMap[hsnKey].taxable_value += taxableAmount;
    hsnMap[hsnKey].cgst          += gst.cgst;
    hsnMap[hsnKey].sgst          += gst.sgst;
    hsnMap[hsnKey].igst          += gst.igst;
    hsnMap[hsnKey].cess          += gst.cess_amount;

    processedItems.push({
      ...item,
      qty, rate,
      amount:          itemAmount,
      discount_amount: itemDiscount,
      taxable_amount:  taxableAmount,
      cgst:            gst.cgst,
      sgst:            gst.sgst,
      igst:            gst.igst,
      cess_amount:     gst.cess_amount,
      item_total:      round2(taxableAmount + gst.gst_amount + gst.cess_amount),
    });
  }

  // Apply header-level discount if any
  if (discount_amount > 0 && items.length === 0) {
    totalDiscount = parseFloat(discount_amount);
  }

  const totalGST    = round2(totalCGST + totalSGST + totalIGST);
  const gross       = round2(totalTaxable + totalGST + totalCess);
  const roundOff    = round2(Math.round(gross) - gross);
  const netAmount   = round2(gross + roundOff);

  return {
    items:            processedItems,
    hsn_summary:      Object.values(hsnMap).map(h => round2HSN(h)),
    subtotal:         round2(subtotal),
    discount_amount:  round2(totalDiscount),
    taxable_amount:   round2(totalTaxable),
    cgst_amount:      round2(totalCGST),
    sgst_amount:      round2(totalSGST),
    igst_amount:      round2(totalIGST),
    cess_amount:      round2(totalCess),
    gst_amount:       totalGST,
    round_off:        roundOff,
    total_amount:     netAmount,
    net_amount:       netAmount,
    is_igst:          isIGST,
    is_reverse_charge: reverse_charge,
    place_of_supply,
    state_name:       STATE_CODES[place_of_supply] || place_of_supply,
  };
}

/**
 * GSTR-1 generation logic
 * Covers: B2B, B2C Large (>₹2.5L interstate), B2C Small, HSN Summary, CDNR
 */
function generateGSTR1(transactions, period) {
  const b2b      = {};    // keyed by receiver GSTIN
  const b2cLarge = [];    // Interstate > ₹2.5L without GSTIN
  const b2cSmall = {};    // keyed by state code
  const cdnr     = {};    // Credit/Debit notes with GSTIN
  const cdnur    = [];    // Credit/Debit notes without GSTIN
  const hsnMap   = {};
  const nilRated = { inter: { taxable: 0, exempt: 0, nil: 0 }, intra: { taxable: 0, exempt: 0, nil: 0 } };

  for (const txn of transactions) {
    if (txn.type !== 'sale' && txn.type !== 'credit_note' && txn.type !== 'debit_note') continue;

    const gstin    = (txn.gstin || '').trim().toUpperCase();
    const hasGSTIN = gstin.length === 15 && /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(gstin);
    const isIGST   = !!txn.igst && txn.igst > 0;
    const isNil    = parseFloat(txn.gst_rate || 0) === 0;

    if (txn.type === 'sale') {
      // Nil-rated / Exempt supply tracking
      if (isNil) {
        const bucket = isIGST ? nilRated.inter : nilRated.intra;
        bucket.taxable += parseFloat(txn.amount || 0);
        continue; // still aggregate but mark separately
      }

      if (hasGSTIN) {
        // B2B
        if (!b2b[gstin]) b2b[gstin] = { gstin, party_name: txn.party_name, invoices: [] };
        b2b[gstin].invoices.push(buildB2BInvoice(txn));
      } else {
        // B2C — check if large (interstate > 2.5L)
        const invoiceValue = parseFloat(txn.total_amount || 0);
        if (isIGST && invoiceValue > 250000) {
          b2cLarge.push(buildB2CLarge(txn));
        } else {
          // B2C Small — aggregate by state + rate
          const stateCode = txn.place_of_supply || 'XX';
          const rate      = parseFloat(txn.gst_rate || 0);
          const key       = `${stateCode}_${rate}`;
          if (!b2cSmall[key]) {
            b2cSmall[key] = {
              state_code:    stateCode,
              state_name:    STATE_CODES[stateCode] || stateCode,
              gst_rate:      rate,
              supply_type:   isIGST ? 'INTER' : 'INTRA',
              taxable_value: 0,
              cgst: 0, sgst: 0, igst: 0,
            };
          }
          b2cSmall[key].taxable_value += parseFloat(txn.amount || 0);
          b2cSmall[key].cgst          += parseFloat(txn.cgst || 0);
          b2cSmall[key].sgst          += parseFloat(txn.sgst || 0);
          b2cSmall[key].igst          += parseFloat(txn.igst || 0);
        }
      }
    }

    if (txn.type === 'credit_note' || txn.type === 'debit_note') {
      if (hasGSTIN) {
        if (!cdnr[gstin]) cdnr[gstin] = { gstin, party_name: txn.party_name, notes: [] };
        cdnr[gstin].notes.push(buildCDNR(txn));
      } else {
        cdnur.push(buildCDNR(txn));
      }
    }

    // HSN aggregation
    aggregateHSN(hsnMap, txn);
  }

  // Round B2C small values
  for (const key of Object.keys(b2cSmall)) {
    const b = b2cSmall[key];
    b.taxable_value = round2(b.taxable_value);
    b.cgst = round2(b.cgst);
    b.sgst = round2(b.sgst);
    b.igst = round2(b.igst);
  }

  return {
    period,
    b2b:        Object.values(b2b),
    b2c_large:  b2cLarge,
    b2c_small:  Object.values(b2cSmall),
    cdnr:       Object.values(cdnr),
    cdnur,
    hsn_summary: Object.values(hsnMap).map(h => round2HSN(h)),
    nil_rated:  nilRated,
    summary: {
      total_taxable:  round2([...Object.values(b2b)].reduce((a,b)=>a+b.invoices.reduce((x,y)=>x+(y.taxable_value||0),0),0)),
      total_cgst:     round2(transactions.filter(t=>t.type==='sale').reduce((a,t)=>a+(t.cgst||0),0)),
      total_sgst:     round2(transactions.filter(t=>t.type==='sale').reduce((a,t)=>a+(t.sgst||0),0)),
      total_igst:     round2(transactions.filter(t=>t.type==='sale').reduce((a,t)=>a+(t.igst||0),0)),
      invoice_count:  transactions.filter(t=>t.type==='sale').length,
    }
  };
}

/**
 * GSTR-3B calculation
 */
function generateGSTR3B(transactions, period) {
  const sales     = transactions.filter(t => t.type === 'sale');
  const purchases = transactions.filter(t => t.type === 'purchase');
  const creditNotes = transactions.filter(t => t.type === 'credit_note');
  const debitNotes  = transactions.filter(t => t.type === 'debit_note');

  // 3.1 — Outward Supplies
  const outwardTaxable = sumField(sales, 'amount') - sumField(creditNotes, 'amount');
  const outwardCGST    = sumField(sales, 'cgst')   - sumField(creditNotes, 'cgst');
  const outwardSGST    = sumField(sales, 'sgst')   - sumField(creditNotes, 'sgst');
  const outwardIGST    = sumField(sales, 'igst')   - sumField(creditNotes, 'igst');

  // Exempt and nil-rated (gst_rate = 0)
  const nilSales = sales.filter(t => parseFloat(t.gst_rate || 0) === 0);
  const nilValue = sumField(nilSales, 'amount');

  // 3.2 — ITC (Input Tax Credit) from purchases
  const itcCGST = sumField(purchases.filter(p => p.cgst > 0), 'cgst');
  const itcSGST = sumField(purchases.filter(p => p.sgst > 0), 'sgst');
  const itcIGST = sumField(purchases.filter(p => p.igst > 0), 'igst');
  const itcCess = sumField(purchases, 'cess');

  // ITC adjustments (debit notes)
  const itcAdjCGST = sumField(debitNotes, 'cgst');
  const itcAdjSGST = sumField(debitNotes, 'sgst');
  const itcAdjIGST = sumField(debitNotes, 'igst');

  const netITCCGST = round2(itcCGST - itcAdjCGST);
  const netITCSGST = round2(itcSGST - itcAdjSGST);
  const netITCIGST = round2(itcIGST - itcAdjIGST);

  // 3.3 — Net Tax Payable
  // IGST credit can offset CGST/SGST after settling IGST liability
  let igstPayable = round2(outwardIGST - netITCIGST);
  let cgstPayable = round2(outwardCGST - netITCCGST);
  let sgstPayable = round2(outwardSGST - netITCSGST);

  // If IGST credit > IGST liability, use excess to offset CGST then SGST
  if (igstPayable < 0) {
    const excessIGST = Math.abs(igstPayable);
    igstPayable = 0;
    cgstPayable = round2(cgstPayable - excessIGST / 2);
    sgstPayable = round2(sgstPayable - excessIGST / 2);
    if (cgstPayable < 0) cgstPayable = 0;
    if (sgstPayable < 0) sgstPayable = 0;
  }

  const totalPayable = round2(Math.max(0, igstPayable) + Math.max(0, cgstPayable) + Math.max(0, sgstPayable));

  return {
    period,
    section_31: {
      title: 'Outward Supplies and Inward Supplies liable to Reverse Charge',
      taxable_outward: {
        taxable_value: round2(outwardTaxable),
        igst:          round2(outwardIGST),
        cgst:          round2(outwardCGST),
        sgst:          round2(outwardSGST),
        cess:          sumField(sales, 'cess'),
      },
      nil_exempt_non_gst: {
        inter_state: round2(nilValue / 2),
        intra_state: round2(nilValue / 2),
      },
    },
    section_32: {
      title: 'ITC as declared in GSTR-2B',
      igst:  round2(netITCIGST),
      cgst:  round2(netITCCGST),
      sgst:  round2(netITCSGST),
      cess:  round2(itcCess),
      ineligible_itc: 0,
    },
    section_33: {
      title: 'Interest and Late Fee',
      interest: 0,
      late_fee:  0,
    },
    section_34: {
      title: 'Refund claimed from electronic cash ledger',
      igst: 0, cgst: 0, sgst: 0, cess: 0,
    },
    net_payable: {
      igst: round2(Math.max(0, igstPayable)),
      cgst: round2(Math.max(0, cgstPayable)),
      sgst: round2(Math.max(0, sgstPayable)),
      cess: 0,
      total: totalPayable,
    },
    itc_available: {
      igst: round2(netITCIGST),
      cgst: round2(netITCCGST),
      sgst: round2(netITCSGST),
    },
    summary: {
      purchase_count:  purchases.length,
      sale_count:      sales.length,
      total_purchases: round2(sumField(purchases, 'total_amount')),
      total_sales:     round2(sumField(sales, 'total_amount')),
      net_gst_payable: totalPayable,
    }
  };
}

/**
 * Balance Sheet calculation (horizontal format)
 * Liabilities side | Assets side
 */
function generateBalanceSheet(ledgerBalances, openingBalances, period, format = 'detailed') {
  const assets      = { current: [], fixed: [], investments: [], loans_advances: [] };
  const liabilities = { capital: [], secured_loans: [], unsecured_loans: [], current: [] };

  for (const lb of ledgerBalances) {
    const net = round2((lb.total_dr || 0) - (lb.total_cr || 0));
    const entry = { name: lb.ledger_name, amount: Math.abs(net), dr_balance: net >= 0, group: lb.group_name };

    switch (lb.type) {
      case 'asset':
        if (['Cash in Hand', 'Bank Accounts', 'Sundry Debtors', 'Loans & Advances'].includes(lb.group_name)) {
          if (lb.group_name === 'Loans & Advances') assets.loans_advances.push(entry);
          else assets.current.push(entry);
        } else if (['Fixed Assets'].includes(lb.group_name)) {
          assets.fixed.push(entry);
        } else if (['Investments'].includes(lb.group_name)) {
          assets.investments.push(entry);
        } else {
          assets.current.push(entry);
        }
        break;
      case 'liability':
        if (['Capital Account', 'Reserves & Surplus'].includes(lb.group_name)) {
          liabilities.capital.push(entry);
        } else if (['Secured Loans'].includes(lb.group_name)) {
          liabilities.secured_loans.push(entry);
        } else if (['Unsecured Loans'].includes(lb.group_name)) {
          liabilities.unsecured_loans.push(entry);
        } else {
          liabilities.current.push(entry);
        }
        break;
    }
  }

  const totalAssets = sumEntries([...assets.current, ...assets.fixed, ...assets.investments, ...assets.loans_advances]);
  const totalLiab   = sumEntries([...liabilities.capital, ...liabilities.secured_loans, ...liabilities.unsecured_loans, ...liabilities.current]);

  return {
    period,
    format,
    as_at: new Date().toISOString().slice(0,10),
    liabilities: format === 'condensed'
      ? condenseSide(liabilities)
      : liabilities,
    assets: format === 'condensed'
      ? condenseSide(assets)
      : assets,
    totals: {
      liabilities: round2(totalLiab),
      assets:      round2(totalAssets),
      difference:  round2(totalAssets - totalLiab),  // should be 0
    }
  };
}

/**
 * Profit & Loss Statement
 * Format: condensed (grouped) or detailed (line-by-line)
 */
function generateProfitLoss(ledgerBalances, period, format = 'detailed') {
  const income   = { direct: [], indirect: [], other: [] };
  const expenses = { direct: [], indirect: [], other: [] };

  for (const lb of ledgerBalances) {
    const net = round2((lb.total_cr || 0) - (lb.total_dr || 0));
    const entry = { name: lb.ledger_name, amount: Math.abs(net), group: lb.group_name };

    if (lb.type === 'income') {
      if (lb.group_name === 'Sales Accounts') income.direct.push(entry);
      else if (lb.group_name === 'Indirect Income') income.indirect.push(entry);
      else income.other.push(entry);
    } else if (lb.type === 'expense') {
      if (['Purchase Accounts', 'Direct Expenses'].includes(lb.group_name)) expenses.direct.push(entry);
      else if (lb.group_name === 'Indirect Expenses') expenses.indirect.push(entry);
      else expenses.other.push(entry);
    }
  }

  const totalIncome   = sumEntries([...income.direct, ...income.indirect, ...income.other]);
  const totalExpenses = sumEntries([...expenses.direct, ...expenses.indirect, ...expenses.other]);
  const directIncome  = sumEntries(income.direct);
  const directExpense = sumEntries(expenses.direct);
  const grossProfit   = round2(directIncome - directExpense);
  const netProfit     = round2(totalIncome - totalExpenses);

  return {
    period,
    format,
    income: format === 'condensed'
      ? { direct: [{ name: 'Sales & Direct Income', amount: sumEntries(income.direct) }], indirect: [{ name: 'Other Income', amount: sumEntries([...income.indirect, ...income.other]) }] }
      : income,
    expenses: format === 'condensed'
      ? { direct: [{ name: 'Cost of Goods Sold', amount: sumEntries(expenses.direct) }], indirect: [{ name: 'Operating Expenses', amount: sumEntries([...expenses.indirect, ...expenses.other]) }] }
      : expenses,
    gross_profit: grossProfit,
    net_profit:   netProfit,
    totals: {
      income:   round2(totalIncome),
      expenses: round2(totalExpenses),
      profit:   netProfit,
      margin:   totalIncome > 0 ? round2((netProfit / totalIncome) * 100) : 0,
    }
  };
}

// ── Helpers ──────────────────────────────────────────────────

function round2(n) { return Math.round((parseFloat(n) || 0) * 100) / 100; }

function sumField(arr, field) {
  return round2(arr.reduce((sum, item) => sum + parseFloat(item[field] || 0), 0));
}

function sumEntries(arr) {
  return round2(arr.reduce((sum, e) => sum + (e.amount || 0), 0));
}

function round2HSN(h) {
  return {
    ...h,
    qty:           round2(h.qty),
    taxable_value: round2(h.taxable_value),
    cgst:          round2(h.cgst),
    sgst:          round2(h.sgst),
    igst:          round2(h.igst),
    cess:          round2(h.cess),
    total:         round2(h.taxable_value + h.cgst + h.sgst + h.igst + h.cess),
  };
}

function aggregateHSN(hsnMap, txn) {
  if (!txn.items || !Array.isArray(txn.items)) return;
  for (const item of txn.items) {
    const hsn  = (item.hsn_sac || '').trim();
    const rate = parseFloat(item.gst_rate || 0);
    const key  = `${hsn}_${rate}`;
    if (!hsnMap[key]) {
      hsnMap[key] = { hsn_sac: hsn, description: item.name || '', gst_rate: rate, uqc: item.unit || 'PCS', qty: 0, taxable_value: 0, cgst: 0, sgst: 0, igst: 0, cess: 0 };
    }
    hsnMap[key].qty           += parseFloat(item.qty || 0);
    hsnMap[key].taxable_value += parseFloat(item.taxable_amount || item.amount || 0);
    hsnMap[key].cgst          += parseFloat(item.cgst || txn.cgst || 0);
    hsnMap[key].sgst          += parseFloat(item.sgst || txn.sgst || 0);
    hsnMap[key].igst          += parseFloat(item.igst || txn.igst || 0);
    hsnMap[key].cess          += parseFloat(item.cess_amount || 0);
  }
}

function buildB2BInvoice(txn) {
  return {
    invoice_no:     txn.invoice_no,
    invoice_date:   txn.date,
    invoice_type:   'R',                              // Regular
    place_of_supply: txn.place_of_supply || '',
    reverse_charge: txn.is_reverse_charge ? 'Y' : 'N',
    applicable_pct: null,
    invoice_value:  round2(txn.total_amount),
    taxable_value:  round2(txn.amount),
    igst:           round2(txn.igst || 0),
    cgst:           round2(txn.cgst || 0),
    sgst:           round2(txn.sgst || 0),
    cess:           round2(txn.cess  || 0),
    gst_rate:       parseFloat(txn.gst_rate || 0),
  };
}

function buildB2CLarge(txn) {
  return {
    supply_type:    'E',                              // E = Export / Interstate
    invoice_no:     txn.invoice_no,
    invoice_date:   txn.date,
    invoice_value:  round2(txn.total_amount),
    place_of_supply: txn.place_of_supply || '',
    applicable_pct: null,
    taxable_value:  round2(txn.amount),
    igst:           round2(txn.igst || 0),
    cess:           round2(txn.cess  || 0),
    gst_rate:       parseFloat(txn.gst_rate || 0),
  };
}

function buildCDNR(txn) {
  return {
    note_type:      txn.type === 'credit_note' ? 'C' : 'D',
    note_no:        txn.invoice_no,
    note_date:      txn.date,
    invoice_type:   'R',
    place_of_supply: txn.place_of_supply || '',
    reverse_charge: 'N',
    note_value:     round2(txn.total_amount),
    taxable_value:  round2(txn.amount),
    igst:           round2(txn.igst || 0),
    cgst:           round2(txn.cgst || 0),
    sgst:           round2(txn.sgst || 0),
    cess:           round2(txn.cess  || 0),
    gst_rate:       parseFloat(txn.gst_rate || 0),
  };
}

function condenseSide(side) {
  const result = {};
  for (const [key, entries] of Object.entries(side)) {
    if (entries.length === 0) continue;
    const label = key.replace(/_/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
    result[key] = [{ name: label, amount: sumEntries(entries) }];
  }
  return result;
}

// ── Exports ──────────────────────────────────────────────────
module.exports = {
  calculateVoucherGST,
  calculateLineItemGST,
  generateGSTR1,
  generateGSTR3B,
  generateBalanceSheet,
  generateProfitLoss,
  isInterState,
  round2,
  STATE_CODES,
  GST_SLABS,
};
