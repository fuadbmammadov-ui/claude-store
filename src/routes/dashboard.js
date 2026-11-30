const express = require('express');
const prisma = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { requireRole } = require('../middleware/auth');
const { buildReport } = require('../utils/financeData');

const router = express.Router();

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function startOfTomorrow() {
  const d = startOfToday();
  d.setDate(d.getDate() + 1);
  return d;
}

router.get('/', asyncHandler(async (req, res) => {
  const from = startOfToday();
  const tomorrow = startOfTomorrow();
  const now = new Date();
  const year = req.query.year ? Number(req.query.year) : now.getFullYear();
  const month = req.query.month ? Number(req.query.month) : now.getMonth() + 1;
  const monthFrom = new Date(Date.UTC(year, month - 1, 1));
  const monthTo = new Date(Date.UTC(year, month, 1));

  const [cashSales, cardSales, transferSales, debtSales, saleItemsToday, debtPaymentsToday, openSession, lowStock, todayReport] = await Promise.all([
    prisma.sale.aggregate({ _sum: { paidAmount: true }, _count: true, where: { paymentType: 'CASH', createdAt: { gte: from }, voided: false } }),
    prisma.sale.aggregate({ _sum: { paidAmount: true }, _count: true, where: { paymentType: 'CARD', createdAt: { gte: from }, voided: false } }),
    prisma.sale.aggregate({ _sum: { paidAmount: true }, _count: true, where: { paymentType: 'TRANSFER', createdAt: { gte: from }, voided: false } }),
    prisma.sale.aggregate({ _sum: { totalAmount: true }, _count: true, where: { paymentType: 'DEBT', createdAt: { gte: from }, voided: false } }),
    prisma.saleItem.findMany({ where: { sale: { createdAt: { gte: from }, voided: false, paymentType: { not: 'DEBT' } } } }),
    prisma.debtPayment.findMany({ where: { paidAt: { gte: from, lt: tomorrow } }, include: { sale: { include: { items: true } } } }),
    prisma.cashSession.findFirst({ where: { closedAt: null } }),
    prisma.product.findMany({ where: { active: true, minStock: { not: null } } }),
    buildReport(prisma, from, tomorrow),
  ]);

  // Satışdan (borcu saymadan) qazanc — satış günü dərhal ödənildiyi üçün satış gününə bağlanır.
  const profitTodayNonDebt = saleItemsToday
    .reduce((sum, it) => sum + (Number(it.lineTotal) - Number(it.purchasePrice) * Number(it.quantity)), 0);

  // Borcdan qazanc — borc satışın günündə deyil, borcun qaytarıldığı gündə tanınır: hər ödənişin
  // məbləği, həmin satışın marja nisbəti (mənfəət/gəlir) ilə mütənasib şəkildə mənfəətə çevrilir.
  const profitTodayDebt = debtPaymentsToday.reduce((sum, p) => {
    const sale = p.sale;
    if (!sale || sale.voided) return sum;
    const saleRevenue = sale.items.reduce((s, it) => s + Number(it.lineTotal), 0);
    const saleProfit = sale.items.reduce((s, it) => s + (Number(it.lineTotal) - Number(it.purchasePrice) * Number(it.quantity)), 0);
    const ratio = saleRevenue > 0 ? saleProfit / saleRevenue : 0;
    return sum + Number(p.amount) * ratio;
  }, 0);
  const profitToday = profitTodayNonDebt + profitTodayDebt;
  const netToday = profitToday - Number(todayReport.sabitXerc) - Number(todayReport.gundelikXerc);

  const lowStockList = lowStock.filter((p) => Number(p.quantity) <= Number(p.minStock));

  // --- selected month KPIs ---
  const [monthSaleItems, report] = await Promise.all([
    prisma.saleItem.findMany({ where: { sale: { createdAt: { gte: monthFrom, lt: monthTo }, voided: false } } }),
    buildReport(prisma, monthFrom, monthTo),
  ]);

  const byProduct = {};
  monthSaleItems.forEach((it) => {
    const key = it.productName;
    if (!byProduct[key]) byProduct[key] = { name: key, qty: 0, revenue: 0, profit: 0 };
    byProduct[key].qty += Number(it.quantity);
    byProduct[key].revenue += Number(it.lineTotal);
    byProduct[key].profit += Number(it.lineTotal) - Number(it.purchasePrice) * Number(it.quantity);
  });
  const productList = Object.values(byProduct);
  const topSelling = [...productList].sort((a, b) => b.revenue - a.revenue).slice(0, 5);
  const topProfit = [...productList].sort((a, b) => b.profit - a.profit).slice(0, 5);

  const supplierDebtAgg = await prisma.stockReceipt.findMany({
    where: { status: 'DEBT' },
    select: { totalAmount: true, paidAmount: true },
  });
  const supplierDebtTotal = supplierDebtAgg.reduce((s, r) => s + (Number(r.totalAmount) - Number(r.paidAmount)), 0);

  res.render('dashboard', {
    cashTotal: Number(cashSales._sum.paidAmount || 0),
    cashCount: cashSales._count,
    cardTotal: Number(cardSales._sum.paidAmount || 0),
    cardCount: cardSales._count,
    transferTotal: Number(transferSales._sum.paidAmount || 0),
    transferCount: transferSales._count,
    debtTotal: Number(debtSales._sum.totalAmount || 0),
    debtCount: debtSales._count,
    profitToday,
    profitTodayNonDebt,
    profitTodayDebt,
    todayReport,
    netToday,
    openSession,
    lowStockList,
    year,
    month,
    report,
    topSelling,
    topProfit,
    supplierDebtTotal,
  });
}));

// Odenis novu uzre satis mebleglerini gosterir - maliyye veziyyetidir, yalniz ADMIN.
router.get('/today-sales', requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const from = startOfToday();
  const type = ['CASH', 'CARD', 'TRANSFER', 'DEBT'].includes(req.query.type) ? req.query.type : null;

  const sales = await prisma.sale.findMany({
    where: { createdAt: { gte: from }, ...(type ? { paymentType: type } : {}) },
    include: { items: true, cashier: true, customer: true, voidedBy: true },
    orderBy: { createdAt: 'desc' },
  });

  const total = sales.filter((x) => !x.voided).reduce((s, x) => s + Number(x.totalAmount), 0);

  res.render('today-sales', { sales, type, total });
}));

module.exports = router;
