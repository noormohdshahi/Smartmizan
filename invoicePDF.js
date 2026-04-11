// services/invoicePDF.js
// ============================================================
//  SMARTMIZAN — Professional Invoice PDF Generator
//  Uses jsPDF + jsPDF-AutoTable
//  Produces GST-compliant invoice with full breakdown
// ============================================================

'use strict';

// Note: In production, install jspdf and jspdf-autotable
// This is the server-side generation logic
// For frontend, the same logic runs in the browser

const { round2 } = require('./gstEngine');

/**
 * Generate a complete GST invoice PDF buffer
 * @param {object} voucher   - voucher data
 * @param {object} company   - company data
 * @param {object} party     - party data
 * @returns {Buffer}         - PDF buffer
 */
async function generateInvoicePDF(voucher, company, party) {
  // Dynamic import for jsPDF (works in Node.js)
  const { jsPDF } = require('jspdf');
  require('jspdf-autotable');

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();

  // ── Colors ──
  const PRIMARY   = [26, 86, 219];    // Blue
  const SECONDARY = [30, 58, 95];     // Dark Blue
  const ACCENT    = [5, 150, 105];    // Green
  const LIGHT     = [248, 250, 252];  // Light gray
  const DARK      = [15, 23, 42];     // Near black
  const MUTED     = [100, 116, 139];  // Gray

  // ── Helper functions ──
  const fmtAmt = n => '₹' + parseFloat(n||0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtDate = d => {
    if (!d) return '';
    const dt = new Date(d);
    return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  };
  const invoiceType = voucher.voucher_type === 'credit_note'
    ? 'CREDIT NOTE' : voucher.voucher_type === 'debit_note'
    ? 'DEBIT NOTE'  : 'TAX INVOICE';

  // ────────────────────────────────────────────────────────
  // HEADER — Company + Invoice Title
  // ────────────────────────────────────────────────────────

  // Blue header bar
  doc.setFillColor(...PRIMARY);
  doc.rect(0, 0, pageW, 38, 'F');

  // Company name
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.setTextColor(255, 255, 255);
  doc.text(company.name || 'Company Name', 12, 13);

  // Company details
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(220, 235, 255);
  const coAddr = [
    company.address, company.city, company.state_name
  ].filter(Boolean).join(', ');
  doc.text(coAddr || '', 12, 19);
  if (company.phone)   doc.text(`Phone: ${company.phone}`, 12, 23.5);
  if (company.email)   doc.text(`Email: ${company.email}`, 12, 28);
  if (company.gstin)   doc.text(`GSTIN: ${company.gstin}`, 12, 32.5);

  // Invoice type label — right side
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.setTextColor(255, 255, 255);
  doc.text(invoiceType, pageW - 12, 13, { align: 'right' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(200, 225, 255);
  doc.text(`Invoice No: ${voucher.voucher_no}`, pageW - 12, 19, { align: 'right' });
  doc.text(`Date: ${fmtDate(voucher.date)}`, pageW - 12, 24, { align: 'right' });
  if (voucher.ref_no) doc.text(`Ref: ${voucher.ref_no}`, pageW - 12, 29, { align: 'right' });

  // ────────────────────────────────────────────────────────
  // PARTY DETAILS — Bill To / Ship To
  // ────────────────────────────────────────────────────────
  let y = 44;

  // Section background
  doc.setFillColor(...LIGHT);
  doc.rect(0, y - 4, pageW, 28, 'F');
  doc.setDrawColor(226, 232, 240);
  doc.rect(0, y - 4, pageW, 28);

  // Bill To
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7);
  doc.setTextColor(...MUTED);
  doc.text('BILL TO', 12, y);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(...DARK);
  doc.text(party?.name || voucher.party_name || 'Customer', 12, y + 5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(...MUTED);
  const partyAddr = [party?.address, party?.city, party?.state].filter(Boolean).join(', ');
  if (partyAddr)       doc.text(partyAddr, 12, y + 10);
  if (party?.phone)    doc.text(`Phone: ${party.phone}`, 12, y + 15);
  if (voucher.party_gstin || party?.gstin) {
    doc.text(`GSTIN: ${voucher.party_gstin || party?.gstin}`, 12, y + 19);
  }

  // Supply info — right side
  const posState = voucher.place_of_supply;
  if (posState) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7);
    doc.setTextColor(...MUTED);
    doc.text('PLACE OF SUPPLY', pageW - 70, y);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(...DARK);
    doc.text(posState, pageW - 70, y + 5);
  }

  if (voucher.is_reverse_charge) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.setTextColor(220, 38, 38);
    doc.text('Reverse Charge: YES', pageW - 70, y + 12);
  }

  y += 30;

  // ────────────────────────────────────────────────────────
  // ITEMS TABLE
  // ────────────────────────────────────────────────────────
  const items = Array.isArray(voucher.items) ? voucher.items : [];
  const isIGST = voucher.is_igst || (voucher.igst_amount > 0 && voucher.cgst_amount === 0);

  // Table columns — adjust based on GST type
  const columns = isIGST
    ? [
        { header: '#',           dataKey: 'no',            styles: { halign: 'center', cellWidth: 8 } },
        { header: 'Item / Description', dataKey: 'name',   styles: { cellWidth: 'auto' } },
        { header: 'HSN/SAC',     dataKey: 'hsn',           styles: { halign: 'center', cellWidth: 20 } },
        { header: 'Qty',         dataKey: 'qty',            styles: { halign: 'right',  cellWidth: 14 } },
        { header: 'Unit',        dataKey: 'unit',           styles: { halign: 'center', cellWidth: 12 } },
        { header: 'Rate',        dataKey: 'rate',           styles: { halign: 'right',  cellWidth: 22 } },
        { header: 'Disc.',       dataKey: 'disc',           styles: { halign: 'right',  cellWidth: 16 } },
        { header: 'Taxable',     dataKey: 'taxable',        styles: { halign: 'right',  cellWidth: 22 } },
        { header: 'GST%',        dataKey: 'gst_rate',       styles: { halign: 'center', cellWidth: 14 } },
        { header: 'IGST',        dataKey: 'igst',           styles: { halign: 'right',  cellWidth: 20 } },
        { header: 'Total',       dataKey: 'total',          styles: { halign: 'right',  cellWidth: 22 } },
      ]
    : [
        { header: '#',           dataKey: 'no',            styles: { halign: 'center', cellWidth: 8 } },
        { header: 'Item / Description', dataKey: 'name',   styles: { cellWidth: 'auto' } },
        { header: 'HSN/SAC',     dataKey: 'hsn',           styles: { halign: 'center', cellWidth: 18 } },
        { header: 'Qty',         dataKey: 'qty',            styles: { halign: 'right',  cellWidth: 12 } },
        { header: 'Rate',        dataKey: 'rate',           styles: { halign: 'right',  cellWidth: 20 } },
        { header: 'Taxable',     dataKey: 'taxable',        styles: { halign: 'right',  cellWidth: 20 } },
        { header: 'GST%',        dataKey: 'gst_rate',       styles: { halign: 'center', cellWidth: 12 } },
        { header: 'CGST',        dataKey: 'cgst',           styles: { halign: 'right',  cellWidth: 18 } },
        { header: 'SGST',        dataKey: 'sgst',           styles: { halign: 'right',  cellWidth: 18 } },
        { header: 'Total',       dataKey: 'total',          styles: { halign: 'right',  cellWidth: 20 } },
      ];

  const rows = items.map((item, i) => {
    const row = {
      no:       i + 1,
      name:     item.name || item.description || '',
      hsn:      item.hsn_sac || '',
      qty:      `${parseFloat(item.qty||1).toLocaleString('en-IN')} ${item.unit||''}`.trim(),
      unit:     item.unit || '',
      rate:     fmtAmt(item.rate),
      disc:     item.discount_amount > 0 ? fmtAmt(item.discount_amount) : '-',
      taxable:  fmtAmt(item.taxable_amount || item.amount),
      gst_rate: `${item.gst_rate || 0}%`,
      cgst:     fmtAmt(item.cgst),
      sgst:     fmtAmt(item.sgst),
      igst:     fmtAmt(item.igst),
      total:    fmtAmt(item.item_total || item.amount),
    };
    return row;
  });

  doc.autoTable({
    startY:   y,
    head:     [columns.map(c => c.header)],
    body:     rows.map(r => columns.map(c => r[c.dataKey] ?? '')),
    margin:   { left: 8, right: 8 },
    theme:    'grid',
    styles: {
      fontSize:  7.5,
      cellPadding: 2.5,
      textColor: DARK,
      lineColor: [226, 232, 240],
      lineWidth: 0.2,
    },
    headStyles: {
      fillColor:  PRIMARY,
      textColor:  [255, 255, 255],
      fontStyle:  'bold',
      fontSize:   7.5,
      halign:     'center',
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    columnStyles: columns.reduce((acc, col, i) => {
      if (col.styles) acc[i] = col.styles;
      return acc;
    }, {}),
  });

  y = doc.lastAutoTable.finalY + 5;

  // ────────────────────────────────────────────────────────
  // TOTALS BLOCK
  // ────────────────────────────────────────────────────────
  const totalsX = pageW - 85;
  const totalsW = 77;

  const totalsRows = [
    ['Subtotal',           fmtAmt(voucher.subtotal || voucher.taxable_amount)],
    ...(parseFloat(voucher.discount_amount||0) > 0 ? [['Discount', `- ${fmtAmt(voucher.discount_amount)}`]] : []),
    ['Taxable Amount',     fmtAmt(voucher.taxable_amount)],
    ...(isIGST
      ? [['IGST', fmtAmt(voucher.igst_amount)]]
      : [
          ['CGST', fmtAmt(voucher.cgst_amount)],
          ['SGST', fmtAmt(voucher.sgst_amount)],
        ]
    ),
    ...(parseFloat(voucher.cess_amount||0) > 0 ? [['CESS', fmtAmt(voucher.cess_amount)]] : []),
    ...(parseFloat(voucher.round_off||0) !== 0   ? [['Round Off', fmtAmt(voucher.round_off)]] : []),
  ];

  const totalsTableY = Math.max(y, pageH - 90);
  let ty = totalsTableY;

  doc.setFillColor(...LIGHT);
  doc.rect(totalsX, ty, totalsW, totalsRows.length * 6 + 14, 'F');
  doc.setDrawColor(...PRIMARY);
  doc.rect(totalsX, ty, totalsW, totalsRows.length * 6 + 14);

  for (const [label, value] of totalsRows) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(...MUTED);
    doc.text(label, totalsX + 4, ty + 4.5);
    doc.setTextColor(...DARK);
    doc.text(value, totalsX + totalsW - 4, ty + 4.5, { align: 'right' });
    ty += 6;
    doc.setDrawColor(226, 232, 240);
    doc.line(totalsX, ty, totalsX + totalsW, ty);
  }

  // Grand total row
  doc.setFillColor(...PRIMARY);
  doc.rect(totalsX, ty, totalsW, 10, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(255, 255, 255);
  doc.text('GRAND TOTAL', totalsX + 4, ty + 6.5);
  doc.text(fmtAmt(voucher.net_amount || voucher.total_amount), totalsX + totalsW - 4, ty + 6.5, { align: 'right' });

  // ── Amount in words ──
  doc.setFont('helvetica', 'italic');
  doc.setFontSize(7.5);
  doc.setTextColor(...MUTED);
  const amtInWords = numberToWords(Math.round(parseFloat(voucher.net_amount || voucher.total_amount || 0)));
  doc.text(`Amount in Words: ${amtInWords} Only`, 12, totalsTableY + 4.5);

  // ────────────────────────────────────────────────────────
  // HSN SUMMARY TABLE
  // ────────────────────────────────────────────────────────
  const hsnSummary = Array.isArray(voucher.hsn_summary) ? voucher.hsn_summary : [];
  if (hsnSummary.length > 0) {
    const hsnY = totalsTableY + totalsRows.length * 6 + 20;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(...SECONDARY);
    doc.text('HSN / SAC SUMMARY', 12, hsnY);

    doc.autoTable({
      startY:   hsnY + 3,
      head:     [['HSN/SAC', 'Description', 'UQC', 'Qty', 'Taxable Value', isIGST ? 'IGST' : 'CGST', isIGST ? '' : 'SGST', 'Total GST']],
      body:     hsnSummary.map(h => [
        h.hsn_sac, h.description, h.uqc,
        round2(h.qty),
        fmtAmt(h.taxable_value),
        isIGST ? fmtAmt(h.igst) : fmtAmt(h.cgst),
        isIGST ? ''              : fmtAmt(h.sgst),
        fmtAmt(h.total || (h.igst || (h.cgst + h.sgst))),
      ]),
      margin:   { left: 8, right: 8 },
      theme:    'grid',
      styles:   { fontSize: 7, cellPadding: 2 },
      headStyles: { fillColor: SECONDARY, textColor: [255,255,255], fontSize: 7 },
    });
  }

  // ────────────────────────────────────────────────────────
  // BANK DETAILS + FOOTER
  // ────────────────────────────────────────────────────────
  const footerY = pageH - 32;

  doc.setFillColor(...LIGHT);
  doc.rect(0, footerY - 2, pageW, 26, 'F');
  doc.setDrawColor(...PRIMARY);
  doc.line(0, footerY - 2, pageW, footerY - 2);

  // Bank details
  if (company.bank_name) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7);
    doc.setTextColor(...SECONDARY);
    doc.text('BANK DETAILS', 12, footerY + 3);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(...DARK);
    doc.text(`Bank: ${company.bank_name}`, 12, footerY + 8);
    if (company.bank_account) doc.text(`A/C: ${company.bank_account}`, 12, footerY + 13);
    if (company.bank_ifsc)    doc.text(`IFSC: ${company.bank_ifsc}`, 12, footerY + 18);
    if (company.upi_id)       doc.text(`UPI: ${company.upi_id}`, 12, footerY + 23);
  }

  // Terms / Narration
  if (voucher.narration) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(7);
    doc.setTextColor(...MUTED);
    doc.text(`Note: ${voucher.narration}`, 70, footerY + 8);
  }

  // Signature block — right
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(...SECONDARY);
  doc.text(`For ${company.name}`, pageW - 12, footerY + 5, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(...MUTED);
  doc.text('Authorised Signatory', pageW - 12, footerY + 20, { align: 'right' });

  // Footer strip
  doc.setFillColor(...PRIMARY);
  doc.rect(0, pageH - 8, pageW, 8, 'F');
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(200, 220, 255);
  doc.text('Thank you for your business!', pageW / 2, pageH - 4, { align: 'center' });
  doc.setTextColor(150, 190, 255);
  doc.text('Generated by Smartmizan Accounting Software', pageW - 8, pageH - 4, { align: 'right' });

  // Page number
  const totalPages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.5);
    doc.setTextColor(150, 190, 255);
    doc.text(`Page ${i} of ${totalPages}`, 8, pageH - 4);
  }

  return doc.output('arraybuffer');
}

// ── Number to Words (Indian format) ──────────────────────────
function numberToWords(num) {
  if (num === 0) return 'Zero Rupees';
  const ones  = ['','One','Two','Three','Four','Five','Six','Seven','Eight','Nine','Ten','Eleven','Twelve','Thirteen','Fourteen','Fifteen','Sixteen','Seventeen','Eighteen','Nineteen'];
  const tens  = ['','','Twenty','Thirty','Forty','Fifty','Sixty','Seventy','Eighty','Ninety'];

  function convert(n) {
    if (n < 20) return ones[n];
    if (n < 100) return tens[Math.floor(n/10)] + (n%10 ? ' '+ones[n%10] : '');
    if (n < 1000) return ones[Math.floor(n/100)] + ' Hundred' + (n%100 ? ' '+convert(n%100) : '');
    if (n < 100000) return convert(Math.floor(n/1000)) + ' Thousand' + (n%1000 ? ' '+convert(n%1000) : '');
    if (n < 10000000) return convert(Math.floor(n/100000)) + ' Lakh' + (n%100000 ? ' '+convert(n%100000) : '');
    return convert(Math.floor(n/10000000)) + ' Crore' + (n%10000000 ? ' '+convert(n%10000000) : '');
  }

  const rupees = Math.floor(num);
  const paise  = Math.round((num - rupees) * 100);
  let result   = convert(rupees) + ' Rupees';
  if (paise > 0) result += ' and ' + convert(paise) + ' Paise';
  return result;
}

module.exports = { generateInvoicePDF, numberToWords };
