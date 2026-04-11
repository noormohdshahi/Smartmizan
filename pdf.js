// routes/pdf.js — Generate and serve invoice PDFs

'use strict';

const router = require('express').Router();
const { query } = require('../utils/db');
const { authenticate } = require('../middleware/auth');

// ── GET /pdf/invoice/:voucherId ──────────────────────────────
router.get('/invoice/:voucherId', authenticate, async (req, res, next) => {
  try {
    const { voucherId } = req.params;

    // Fetch voucher with company and party
    const v = await query(`
      SELECT v.*, c.name AS company_name, c.gstin AS company_gstin,
             c.address AS company_address, c.city AS company_city,
             c.state_name, c.phone AS company_phone, c.email AS company_email,
             c.bank_name, c.bank_account, c.bank_ifsc, c.upi_id,
             c.state_code AS company_state_code
      FROM vouchers v
      JOIN companies c ON c.id = v.company_id
      WHERE v.id = $1 AND c.user_id = $2
    `, [voucherId, req.user.id]);

    if (!v.rows.length) return res.status(404).json({ error: 'Voucher not found' });

    const voucher = v.rows[0];

    // Fetch party
    const partyQ = voucher.party_id
      ? await query('SELECT * FROM parties WHERE id=$1', [voucher.party_id])
      : { rows: [] };
    const party = partyQ.rows[0] || null;

    // Build company object
    const company = {
      name:       voucher.company_name,
      gstin:      voucher.company_gstin,
      address:    voucher.company_address,
      city:       voucher.company_city,
      state_name: voucher.state_name,
      phone:      voucher.company_phone,
      email:      voucher.company_email,
      bank_name:  voucher.bank_name,
      bank_account: voucher.bank_account,
      bank_ifsc:  voucher.bank_ifsc,
      upi_id:     voucher.upi_id,
      state_code: voucher.company_state_code,
    };

    // Generate PDF
    const { generateInvoicePDF } = require('../services/invoicePDF');
    const pdfBuffer = await generateInvoicePDF(voucher, company, party);

    const filename = `Invoice_${voucher.voucher_no.replace(/\//g,'-')}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.byteLength);
    res.send(Buffer.from(pdfBuffer));

  } catch (err) { next(err); }
});

// ── GET /pdf/gstr1/:companyId/:period ───────────────────────
router.get('/gstr1/:companyId/:period', authenticate, async (req, res, next) => {
  try {
    const { companyId, period } = req.params;

    const co = await query('SELECT * FROM companies WHERE id=$1 AND user_id=$2', [companyId, req.user.id]);
    if (!co.rows.length) return res.status(403).json({ error: 'Access denied' });

    const txns = await query(
      'SELECT * FROM transactions WHERE company_id=$1 AND period=$2 ORDER BY date',
      [companyId, period]
    );

    const { generateGSTR1 } = require('../services/gstEngine');
    const gstr1 = generateGSTR1(txns.rows, period);

    // Generate GSTR-1 PDF
    const pdfBuf = await generateGSTR1PDF(gstr1, co.rows[0], period);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=GSTR1_${co.rows[0].gstin}_${period}.pdf`);
    res.send(Buffer.from(pdfBuf));

  } catch (err) { next(err); }
});

// ── GSTR-1 PDF Generator ─────────────────────────────────────
async function generateGSTR1PDF(gstr1, company, period) {
  const { jsPDF } = require('jspdf');
  require('jspdf-autotable');

  const doc   = new jsPDF('landscape', 'mm', 'a4');
  const pageW = doc.internal.pageSize.getWidth();
  const PRIMARY = [26, 86, 219];

  // Header
  doc.setFillColor(...PRIMARY);
  doc.rect(0, 0, pageW, 22, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.setTextColor(255,255,255);
  doc.text('GSTR-1 — Details of Outward Supplies', pageW/2, 10, { align: 'center' });
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text(`GSTIN: ${company.gstin || 'N/A'}  |  Period: ${period}  |  Company: ${company.name}`, pageW/2, 17, { align: 'center' });

  let y = 28;

  // B2B Section
  if (gstr1.b2b.length > 0) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(26,86,219);
    doc.text('4A. B2B Invoices (Registered)', 10, y);
    y += 4;

    const b2bRows = [];
    for (const g of gstr1.b2b) {
      for (const inv of g.invoices) {
        b2bRows.push([g.gstin, g.party_name || '', inv.invoice_no, inv.invoice_date, inv.place_of_supply, inv.invoice_value, inv.taxable_value, inv.cgst, inv.sgst, inv.igst, inv.cess]);
      }
    }

    doc.autoTable({
      startY: y,
      head: [['Receiver GSTIN','Party Name','Invoice No','Date','POS','Invoice Value','Taxable Value','CGST','SGST','IGST','CESS']],
      body: b2bRows,
      margin: { left:8, right:8 },
      theme: 'grid',
      styles: { fontSize:7, cellPadding:2 },
      headStyles: { fillColor: PRIMARY, textColor:[255,255,255] },
    });
    y = doc.lastAutoTable.finalY + 8;
  }

  // B2C Small
  if (gstr1.b2c_small.length > 0) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(26,86,219);
    doc.text('7. B2C Others (Unregistered)', 10, y);
    y += 4;

    doc.autoTable({
      startY: y,
      head: [['State','Supply Type','GST Rate','Taxable Value','CGST','SGST','IGST']],
      body: gstr1.b2c_small.map(s => [s.state_name, s.supply_type, `${s.gst_rate}%`, s.taxable_value, s.cgst, s.sgst, s.igst]),
      margin: { left:8, right:8 },
      theme: 'grid',
      styles: { fontSize:7, cellPadding:2 },
      headStyles: { fillColor: PRIMARY, textColor:[255,255,255] },
    });
    y = doc.lastAutoTable.finalY + 8;
  }

  // HSN Summary
  if (gstr1.hsn_summary.length > 0) {
    doc.addPage();
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(26,86,219);
    doc.text('12. HSN Summary', 10, 15);

    doc.autoTable({
      startY: 20,
      head: [['HSN/SAC','Description','UQC','Total Qty','Total Value','Taxable Value','CGST','SGST','IGST','CESS']],
      body: gstr1.hsn_summary.map(h => [h.hsn_sac, h.description, h.uqc, h.qty, h.total, h.taxable_value, h.cgst, h.sgst, h.igst, h.cess]),
      margin: { left:8, right:8 },
      theme: 'grid',
      styles: { fontSize:7, cellPadding:2 },
      headStyles: { fillColor: PRIMARY, textColor:[255,255,255] },
    });
  }

  // Summary box
  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 10,
    head: [['Summary','Amount']],
    body: [
      ['Total Taxable Value', `₹${gstr1.summary.total_taxable}`],
      ['Total CGST',          `₹${gstr1.summary.total_cgst}`],
      ['Total SGST',          `₹${gstr1.summary.total_sgst}`],
      ['Total IGST',          `₹${gstr1.summary.total_igst}`],
      ['Total Invoices',      gstr1.summary.invoice_count],
    ],
    margin: { left: pageW - 90 },
    theme: 'grid',
    styles: { fontSize:8, cellPadding:3 },
    headStyles: { fillColor: [5,150,105], textColor:[255,255,255] },
    columnStyles: { 1: { halign:'right', fontStyle:'bold' } },
  });

  return doc.output('arraybuffer');
}

module.exports = router;
