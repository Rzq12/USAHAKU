import ExcelJS from 'exceljs';
import { pool } from '../db/pool.js';
import * as reports from '../db/reports.js';
import { listAssets } from '../db/assets.js';
import { getBusiness } from '../db/business.js';
import {
  accumulatedAmortization,
  amortizationBetween,
  bookValue,
  disposalLossBetween,
  isDisposed,
} from '../lib/amortization.js';
import { addDays, daysBetween } from '../lib/dates.js';
import { formatDateLong, formatPrintedAt } from '../lib/format.js';
import { toCsv } from '../lib/csv.js';
import { reportPdf, reportsPdf } from '../lib/pdf.js';
import { formatQty } from '../lib/money.js';

const money = (key, label) => ({ key, label, numeric: true, money: true });
const text = (key, label) => ({ key, label });
const periodLabel = (from, to) =>
  `Untuk periode ${formatDateLong(from)} s.d. ${formatDateLong(to)}`;
const ACCRUAL_BASIS = 'Basis akrual, dalam Rupiah';
const LABEL_AMOUNT_COLUMNS = [text('label', 'Keterangan'), money('amount', 'Jumlah')];

const DISPOSAL_LOSS = {
  category_id: 'asset-disposal-loss',
  name: 'Kerugian Pelepasan Harta',
  pl_group: 'other_expense',
  parent_name: null,
};

/*
 * Depreciation and amortization of the asset register are expenses without cash: they are
 * computed for the range and added to their expense category, next to the cash expenses.
 * A disposal gives up the book value left, less any sale proceeds: a loss is an other
 * expense of the disposal month, a gain (proceeds above book value) is other income.
 */
function withRegister(expenses, assets, from, to, openingDate) {
  const byCategory = new Map(expenses.map((row) => [row.category_id, { ...row }]));
  const add = (base, amount) => {
    const row = byCategory.get(base.category_id) ?? { ...base, amount: 0 };
    row.amount += amount;
    byCategory.set(base.category_id, row);
  };
  let disposalGain = 0;
  for (const asset of assets) {
    const amount = amortizationBetween(asset, from, to, openingDate);
    if (amount !== 0) {
      add(
        {
          category_id: asset.expense_category_id,
          name: asset.expense_category_name,
          pl_group: asset.expense_pl_group,
          parent_name: asset.expense_parent_name,
        },
        amount,
      );
    }
    const loss = disposalLossBetween(asset, from, to, openingDate);
    if (loss > 0) add(DISPOSAL_LOSS, loss);
    if (loss < 0) disposalGain -= loss;
  }
  return {
    expenses: [...byCategory.values()].sort((a, b) => b.amount - a.amount),
    disposalGain,
  };
}

async function recognizedFigures(businessId, from, to) {
  const [cashExpenses, assets, business] = await Promise.all([
    reports.expensesByCategory(pool, businessId, from, to),
    listAssets(pool, businessId, to),
    getBusiness(pool, businessId),
  ]);
  return withRegister(cashExpenses, assets, from, to, business.opening_date);
}

async function profitLossFigures(businessId, from, to) {
  const [sales, other, register] = await Promise.all([
    reports.salesTotals(pool, businessId, from, to),
    reports.otherIncome(pool, businessId, from, to),
    recognizedFigures(businessId, from, to),
  ]);
  const { expenses, disposalGain } = register;
  const otherIncome = other.amount + disposalGain;
  const operating = expenses.filter((row) => row.pl_group === 'operating_expense');
  const otherExpense = expenses.filter((row) => row.pl_group === 'other_expense');
  const sum = (rows) => rows.reduce((total, row) => total + row.amount, 0);
  const grossProfit = sales.revenue - sales.cogs;
  const operatingTotal = sum(operating);
  const otherExpenseTotal = sum(otherExpense);
  const operatingProfit = grossProfit - operatingTotal;
  return {
    revenue: sales.revenue,
    cogs: sales.cogs,
    gross_profit: grossProfit,
    operating,
    operating_total: operatingTotal,
    operating_profit: operatingProfit,
    other_income: otherIncome,
    other_expense: otherExpense,
    other_expense_total: otherExpenseTotal,
    net_profit: operatingProfit + otherIncome - otherExpenseTotal,
    has_data:
      sales.sale_count > 0 || expenses.length > 0 || other.line_count > 0 || disposalGain > 0,
  };
}

/**
 * Expense categories of one group, each child under its parent, largest first.
 * Both periods share one list so a category that only spent last period still shows.
 */
function expenseGroups(current, previous, group) {
  const groups = new Map();
  const collect = (figures, key) => {
    for (const row of figures?.[group] ?? []) {
      const groupName = row.parent_name ?? row.name;
      if (!groups.has(groupName)) groups.set(groupName, new Map());
      const lines = groups.get(groupName);
      const line = lines.get(row.name) ?? { name: row.name, current: 0, previous: 0 };
      line[key] += row.amount;
      lines.set(row.name, line);
    }
  };
  collect(current, 'current');
  collect(previous, 'previous');
  const total = (lines, key) => lines.reduce((sum, line) => sum + line[key], 0);
  return [...groups.entries()]
    .map(([name, lines]) => ({
      name,
      lines: [...lines.values()].sort((a, b) => b.current - a.current),
    }))
    .map((item) => ({
      ...item,
      current: total(item.lines, 'current'),
      previous: total(item.lines, 'previous'),
    }))
    .sort((a, b) => b.current - a.current);
}

/** Zahir's order: revenue, cost of revenue, gross, operating groups, operating profit, other, net. */
function plRows(current, previous) {
  const line = (label, value, previousValue, style = {}) => {
    const row = { label, amount: value, ...style };
    if (previous) {
      row.previous = previousValue;
      row.change = value - previousValue;
    }
    return row;
  };
  const heading = (label, indent = 0) => {
    const row = { label, amount: null, heading: true, indent };
    if (previous) Object.assign(row, { previous: null, change: null });
    return row;
  };
  const total = (label, figure, style = {}) =>
    line(label, current[figure], previous?.[figure], { emphasis: true, ...style });

  const groupRows = (group) =>
    expenseGroups(current, previous, group).flatMap((item) => {
      const [only] = item.lines;
      if (item.lines.length === 1 && only.name === item.name) {
        return [line(item.name, only.current, only.previous, { indent: 1 })];
      }
      return [
        heading(item.name, 1),
        ...item.lines.map((child) =>
          line(
            child.name === item.name ? `${child.name} lainnya` : child.name,
            child.current,
            child.previous,
            {
              indent: 2,
            },
          ),
        ),
        line(`Total ${item.name}`, item.current, item.previous, { emphasis: true, indent: 1 }),
      ];
    });
  const otherExpenseRows = groupRows('other_expense');

  return [
    heading('Pendapatan'),
    line('Pendapatan penjualan', current.revenue, previous?.revenue, { indent: 1 }),
    total('Total pendapatan', 'revenue'),
    heading('Beban atas Pendapatan'),
    line('Harga pokok penjualan', current.cogs, previous?.cogs, { indent: 1 }),
    total('Total beban atas pendapatan', 'cogs'),
    total('Laba kotor', 'gross_profit'),
    heading('Beban Operasional'),
    ...groupRows('operating'),
    total('Total beban operasional', 'operating_total'),
    total('Laba operasi', 'operating_profit'),
    line('Pendapatan lain', current.other_income, previous?.other_income),
    ...(otherExpenseRows.length === 0
      ? []
      : [
          heading('Beban Lain'),
          ...otherExpenseRows,
          total('Total beban lain', 'other_expense_total'),
        ]),
    total('Laba bersih', 'net_profit', { double: true }),
  ];
}

async function profitLoss(businessId, { from, to, compare }) {
  const current = await profitLossFigures(businessId, from, to);
  let previous = null;
  let previousRange = null;
  if (compare) {
    const previousTo = addDays(from, -1);
    const previousFrom = addDays(previousTo, -daysBetween(from, to));
    previous = await profitLossFigures(businessId, previousFrom, previousTo);
    previousRange = { from: previousFrom, to: previousTo };
  }
  const columns = [text('label', 'Keterangan'), money('amount', 'Periode ini')];
  if (previous) columns.push(money('previous', 'Periode sebelumnya'), money('change', 'Selisih'));
  return {
    title: 'Laporan Laba Rugi',
    subtitle: periodLabel(from, to),
    basis: ACCRUAL_BASIS,
    columns,
    rows: plRows(current, previous),
    notes: previousRange
      ? [
          `Periode sebelumnya: ${formatDateLong(previousRange.from)} s.d. ${formatDateLong(previousRange.to)}.`,
        ]
      : [],
    totals: {
      revenue: current.revenue,
      cogs: current.cogs,
      gross_profit: current.gross_profit,
      operating_expenses: current.operating_total,
      operating_profit: current.operating_profit,
      other_income: current.other_income,
      other_expenses: current.other_expense_total,
      net_profit: current.net_profit,
    },
    previous_range: previousRange,
    is_empty: !current.has_data && !previous?.has_data,
  };
}

const CASH_ACTIVITIES = [
  { key: 'operating', label: 'operasi' },
  { key: 'investing', label: 'investasi' },
  { key: 'financing', label: 'pendanaan' },
];

function activityNet(categories, activity) {
  return categories
    .filter((row) => row.activity === activity)
    .reduce((sum, row) => sum + (row.type === 'income' ? row.amount : -row.amount), 0);
}

function cashSummaryRows(totals, categories) {
  const rows = [
    { label: 'Saldo awal kas dan bank', amount: totals.opening },
    { label: 'Penerimaan kas', amount: totals.money_in },
    { label: 'Pengeluaran kas', amount: -totals.money_out },
    { label: 'Arus kas bersih', amount: totals.net_cash_flow, emphasis: true },
  ];
  if (categories.some((row) => row.activity !== 'operating')) {
    for (const activity of CASH_ACTIVITIES) {
      rows.push({
        label: `Dari aktivitas ${activity.label}`,
        amount: activityNet(categories, activity.key),
        indent: true,
      });
    }
  }
  if (totals.transfer_net !== 0) {
    rows.push({ label: 'Transfer bersih', amount: totals.transfer_net });
  }
  if (totals.excluded_net !== 0) {
    rows.push({ label: 'Transaksi dikecualikan', amount: totals.excluded_net });
  }
  rows.push({
    label: 'Saldo akhir kas dan bank',
    amount: totals.closing,
    emphasis: true,
    double: true,
  });
  return rows;
}

/** One SAK EMKM activity: receipts, payments in parentheses, and the net of the two. */
function cashActivitySection(activity, categories) {
  const lines = categories.filter((row) => row.activity === activity.key);
  const receipts = lines.filter((row) => row.type === 'income');
  const payments = lines.filter((row) => row.type === 'expense');
  const sum = (rows) => rows.reduce((total, row) => total + row.amount, 0);
  const rows = [];
  if (receipts.length > 0) {
    rows.push(...receipts.map((row) => ({ label: row.name, amount: row.amount })));
    rows.push({ label: 'Total penerimaan', amount: sum(receipts), emphasis: true });
  }
  if (payments.length > 0) {
    rows.push(...payments.map((row) => ({ label: row.name, amount: -row.amount })));
    rows.push({ label: 'Total pengeluaran', amount: -sum(payments), emphasis: true });
  }
  rows.push({
    label: `Arus kas bersih dari aktivitas ${activity.label}`,
    amount: sum(receipts) - sum(payments),
    emphasis: true,
    double: true,
  });
  return {
    title: `Arus kas dari aktivitas ${activity.label}`,
    plain: true,
    columns: LABEL_AMOUNT_COLUMNS,
    rows,
  };
}

function cashActivitySections(categories) {
  return CASH_ACTIVITIES.filter(
    (activity) =>
      activity.key === 'operating' || categories.some((row) => row.activity === activity.key),
  ).map((activity) => cashActivitySection(activity, categories));
}

/*
 * Zahir closes with the net change, the opening balance, and the closing balance. Transfers
 * and excluded transactions move a balance without being receipts or payments, so they
 * get their own lines here; otherwise opening plus change would not reach the closing.
 */
function cashClosingSection(totals) {
  return {
    title: 'Perubahan kas',
    plain: true,
    columns: LABEL_AMOUNT_COLUMNS,
    rows: [
      { label: 'Kenaikan (penurunan) kas', amount: totals.net_cash_flow, emphasis: true },
      ...lineIfAny('Transfer bersih', totals.transfer_net),
      ...lineIfAny('Transaksi dikecualikan', totals.excluded_net),
      { label: 'Saldo awal kas dan bank', amount: totals.opening },
      { label: 'Saldo akhir kas dan bank', amount: totals.closing, emphasis: true, double: true },
    ],
  };
}

function cashFlowNotes(totals, accountId) {
  const notes = [
    'Transfer antar akun tidak dihitung sebagai penerimaan atau pengeluaran.',
    'Aktivitas mengikuti pengaturan pada setiap kategori.',
  ];
  if (accountId) notes.push('Laporan ini hanya mencakup satu akun.');
  if (totals.excluded_net !== 0) {
    notes.push(
      'Dikecualikan: transaksi yang ditandai keluar dari laporan. Tetap memengaruhi saldo, tetapi tidak dihitung sebagai penerimaan atau pengeluaran.',
    );
  }
  return notes;
}

async function cashFlow(businessId, { from, to, account_id }) {
  const [accounts, categories] = await Promise.all([
    reports.cashFlowByAccount(pool, businessId, from, to, account_id),
    reports.cashFlowByCategory(pool, businessId, from, to, account_id),
  ]);
  const accountRows = accounts.map((account) => ({
    name: account.name,
    opening: account.opening,
    money_in: account.money_in,
    money_out: account.money_out,
    transfer_net: account.transfer_net,
    excluded_net: account.excluded_net,
    closing:
      account.opening +
      account.money_in -
      account.money_out +
      account.transfer_net +
      account.excluded_net,
  }));
  const moneyIn = accountRows.reduce((sum, row) => sum + row.money_in, 0);
  const moneyOut = accountRows.reduce((sum, row) => sum + row.money_out, 0);
  const totals = {
    opening: accountRows.reduce((sum, row) => sum + row.opening, 0),
    money_in: moneyIn,
    money_out: moneyOut,
    net_cash_flow: moneyIn - moneyOut,
    transfer_net: accountRows.reduce((sum, row) => sum + row.transfer_net, 0),
    excluded_net: accountRows.reduce((sum, row) => sum + row.excluded_net, 0),
    closing: accountRows.reduce((sum, row) => sum + row.closing, 0),
  };
  const hasExcluded = accountRows.some((row) => row.excluded_net !== 0);
  return {
    title: 'Laporan Arus Kas',
    subtitle: periodLabel(from, to),
    basis: 'Basis kas, dalam Rupiah',
    sections: [
      {
        title: 'Ringkasan',
        plain: true,
        // The PDF reads top to bottom like Zahir and ends with the closing block instead.
        screen_only: true,
        columns: LABEL_AMOUNT_COLUMNS,
        rows: cashSummaryRows(totals, categories),
      },
      ...cashActivitySections(categories),
      cashClosingSection(totals),
      {
        title: 'Rincian per akun',
        columns: [
          text('name', 'Akun'),
          money('opening', 'Saldo awal'),
          money('money_in', 'Masuk'),
          money('money_out', 'Keluar'),
          money('transfer_net', 'Transfer bersih'),
          ...(hasExcluded ? [money('excluded_net', 'Dikecualikan')] : []),
          money('closing', 'Saldo akhir'),
        ],
        rows: [...accountRows, { name: 'Total', ...totals, emphasis: true, double: true }],
      },
    ],
    notes: cashFlowNotes(totals, account_id),
    totals,
    is_empty: moneyIn === 0 && moneyOut === 0 && !accountRows.some((row) => row.transfer_net !== 0),
  };
}

async function salesByProduct(businessId, { from, to }) {
  const [lines, sales] = await Promise.all([
    reports.salesByProduct(pool, businessId, from, to),
    reports.salesTotals(pool, businessId, from, to),
  ]);
  const rows = lines.map((line) => ({
    name: line.name,
    qty: `${formatQty(line.qty)} ${line.unit}`.trim(),
    revenue: line.revenue,
    cogs: line.cogs,
    margin: line.revenue - line.cogs,
  }));
  if (sales.discount > 0) {
    rows.push({ name: 'Diskon penjualan', revenue: -sales.discount, margin: -sales.discount });
  }
  const totals = {
    revenue: sales.revenue,
    cogs: sales.cogs,
    margin: sales.revenue - sales.cogs,
  };
  return {
    title: 'Laporan Penjualan per Produk',
    subtitle: periodLabel(from, to),
    basis: ACCRUAL_BASIS,
    columns: [
      text('name', 'Produk'),
      { key: 'qty', label: 'Jumlah', numeric: true },
      money('revenue', 'Pendapatan'),
      money('cogs', 'HPP'),
      money('margin', 'Margin'),
    ],
    rows: [...rows, { name: 'Total', ...totals, emphasis: true, double: true }],
    totals,
    is_empty: lines.length === 0,
  };
}

async function expenseByCategory(businessId, { from, to }) {
  const { expenses } = await recognizedFigures(businessId, from, to);
  const counted = expenses.filter((row) => row.pl_group !== 'inventory');
  const total = counted.reduce((sum, row) => sum + row.amount, 0);
  return {
    title: 'Laporan Pengeluaran per Kategori',
    subtitle: periodLabel(from, to),
    basis: ACCRUAL_BASIS,
    notes: ['Tidak termasuk pembelian stok serta aktivitas investasi dan pendanaan.'],
    columns: [
      text('name', 'Kategori'),
      money('amount', 'Jumlah'),
      { key: 'share', label: 'Porsi', numeric: true },
    ],
    rows: [
      ...counted.map((row) => ({
        name: row.name,
        amount: row.amount,
        share: `${((row.amount * 100) / total).toFixed(1).replace('.', ',')}%`,
      })),
      {
        name: 'Total',
        amount: total,
        share: counted.length ? '100%' : '',
        emphasis: true,
        double: true,
      },
    ],
    totals: { amount: total },
    is_empty: counted.length === 0,
  };
}

/*
 * usahaku keeps single-entry books, so the balance sheet is derived, not read from a ledger.
 * Financing categories carry no loan or equity flag: a name with "pinjam" or "angsuran"
 * is a loan, other financing receipts are capital, other financing payments are drawings.
 */
const LOAN_NAME = /pinjam|angsuran/i;
const EARLIEST_DATE = '1900-01-01';
const monthStart = (date) => `${date.slice(0, 8)}01`;

function nonOperatingTotals(rows) {
  const sum = (filter) => rows.filter(filter).reduce((total, row) => total + row.amount, 0);
  const financing = (row) => row.activity === 'financing';
  const isLoan = (row) => financing(row) && LOAN_NAME.test(row.name);
  return {
    fixed_assets:
      sum((row) => row.activity === 'investing' && row.type === 'expense') -
      sum((row) => row.activity === 'investing' && row.type === 'income'),
    loans:
      sum((row) => isLoan(row) && row.type === 'income') -
      sum((row) => isLoan(row) && row.type === 'expense'),
    paid_in_capital: sum((row) => financing(row) && !isLoan(row) && row.type === 'income'),
    drawings: 0 - sum((row) => financing(row) && !isLoan(row) && row.type === 'expense'),
    has_financing: rows.some(financing),
  };
}

/** Sums per balance sheet line (group_name), in the order the groups first appear. */
function sumByGroup(assets, value) {
  const groups = new Map();
  for (const asset of assets) {
    groups.set(asset.group_name, (groups.get(asset.group_name) ?? 0) + value(asset));
  }
  return [...groups.entries()].map(([name, amount]) => ({ name, amount }));
}

/*
 * Register figures on one date. Opening value is what the register adds to the opening
 * position: book value the day before the opening date, or cost when there is none. A
 * purchased asset is not part of it: the cash that paid for it already left an account.
 */
function registerTotals(assets, asOf, openingDate) {
  // A disposed asset has left the balance sheet; it still belongs to the opening position.
  const owned = assets.filter((asset) => !isDisposed(asset, asOf));
  const prepaid = owned.filter((asset) => asset.kind === 'prepaid');
  const fixed = owned.filter((asset) => asset.kind === 'fixed');
  const sum = (rows) => rows.reduce((total, row) => total + row.amount, 0);
  const prepaidGroups = sumByGroup(prepaid, (asset) => bookValue(asset, asOf, openingDate));
  const fixedGroups = sumByGroup(fixed, (asset) => asset.cost);
  const depreciationGroups = sumByGroup(
    fixed,
    (asset) => -accumulatedAmortization(asset, asOf, openingDate),
  );
  const openingValue = assets
    .filter((asset) => !asset.purchase_transaction_id)
    .reduce(
      (total, asset) =>
        total +
        (openingDate ? bookValue(asset, addDays(openingDate, -1), openingDate) : asset.cost),
      0,
    );
  return {
    prepaidGroups,
    fixedGroups,
    depreciationGroups,
    prepaid: sum(prepaidGroups),
    fixedCost: sum(fixedGroups),
    accumulated: sum(depreciationGroups),
    openingValue,
  };
}

function balanceSheetNotes(totals, periodStart, hasFinancing, context) {
  const notes = [
    'Persediaan dinilai dengan harga modal produk saat ini.',
    `Buku ditutup tiap bulan seperti Zahir: Laba Tahun Berjalan adalah laba sejak ${formatDateLong(periodStart)}, laba sebelum tanggal itu masuk Laba Ditahan.`,
  ];
  if (context.purchasedFixedAssets !== 0) {
    notes.push(
      'Harta tetap dari kategori pembelian peralatan dicatat sebesar harga beli, tanpa penyusutan. Supaya disusutkan, catat pembeliannya di halaman Saldo Awal dan Harta.',
    );
  }
  if (context.hasRegister) {
    notes.push(
      'Penyusutan dan amortisasi dihitung garis lurus dari daftar harta, diakui setiap akhir bulan, dibulatkan ke rupiah.',
    );
  }
  if (context.openingDate && context.hasOpeningCapital) {
    notes.push(
      `Saldo awal per ${formatDateLong(context.openingDate)}. Laba Ditahan awal dihitung dari harta awal dikurangi modal awal.`,
    );
  }
  if (hasFinancing) {
    notes.push(
      'Kategori pendanaan yang namanya memuat "pinjam" atau "angsuran" dihitung sebagai Utang Jangka Panjang. Pemasukan pendanaan lain dihitung sebagai Modal Disetor, pengeluarannya sebagai Prive.',
    );
  }
  if (totals.adjustment !== 0) {
    notes.push(
      'Penyesuaian Saldo: selisih antara harta dan sumbernya karena pencatatan satu sisi, misalnya harga modal produk yang diubah, stok masuk tanpa pengeluaran, penjualan produk yang stoknya tidak dilacak, atau transaksi yang dikecualikan dari laporan.',
    );
  }
  return notes;
}

/** Rows whose amount is zero are left out, except the ones every balance sheet carries. */
const lineIfAny = (label, amount, extra = {}) =>
  amount === 0 ? [] : [{ label, amount, ...extra }];

function balanceSheetSections(accounts, totals, register, capitalLabel) {
  const section = (title, rows) => ({ title, plain: true, columns: LABEL_AMOUNT_COLUMNS, rows });
  const total = (label, amount, double = false) => ({ label, amount, emphasis: true, double });
  const groupLines = (groups, prefix = '') =>
    groups
      .filter((group) => group.amount !== 0)
      .map((group) => ({ label: `${prefix}${group.name}`, amount: group.amount, indent: true }));
  const hasFixed = totals.purchased_fixed_assets !== 0 || register.fixedCost !== 0;
  return [
    section('Harta', [
      ...accounts
        .filter((account) => account.balance !== 0)
        .map((account) => ({ label: account.name, amount: account.balance, indent: true })),
      total('Total Kas dan Bank', totals.cash),
      ...lineIfAny('Piutang Usaha', totals.receivables),
      ...lineIfAny('Persediaan Barang', totals.inventory),
      ...groupLines(register.prepaidGroups),
      total('Total Harta Lancar', totals.current_assets),
      ...(hasFixed
        ? [
            ...lineIfAny('Harta Tetap Berwujud', totals.purchased_fixed_assets, { indent: true }),
            ...groupLines(register.fixedGroups),
            ...groupLines(register.depreciationGroups, 'Akumulasi Penyusutan '),
            total('Total Harta Tetap', totals.fixed_assets),
          ]
        : []),
      total('Total Harta', totals.total_assets, true),
    ]),
    section('Kewajiban', [
      ...lineIfAny('Utang Usaha', totals.payables),
      ...lineIfAny('Utang Jangka Panjang', totals.loans),
      total('Total Kewajiban', totals.total_liabilities),
    ]),
    section('Modal', [
      { label: capitalLabel, amount: totals.opening_equity },
      ...lineIfAny('Modal Disetor', totals.paid_in_capital),
      ...lineIfAny('Prive', totals.drawings),
      { label: 'Laba Ditahan', amount: totals.retained_earnings },
      { label: 'Laba Tahun Berjalan', amount: totals.current_year_profit },
      ...lineIfAny('Penyesuaian Saldo', totals.adjustment),
      total('Total Modal', totals.total_equity),
      total('Total Kewajiban dan Modal', totals.total_liabilities_and_equity, true),
    ]),
  ];
}

/*
 * Position on one date (`to`). Profit splits at the first day of that date's month, because
 * Zahir closes the books monthly: earlier months sit in Laba Ditahan, and Laba Tahun Berjalan
 * (totals.current_year_profit, name kept for the API) is the month's profit. With an opening capital, the opening position splits into that capital and opening
 * retained earnings, which are derived (opening assets minus capital), never typed in.
 */
async function balanceSheet(businessId, { to }) {
  const periodStart = monthStart(to);
  const [figures, retained, currentYear, assets, business] = await Promise.all([
    reports.balanceSheetFigures(pool, businessId, to),
    profitLossFigures(businessId, EARLIEST_DATE, addDays(periodStart, -1)),
    profitLossFigures(businessId, periodStart, to),
    listAssets(pool, businessId, to),
    getBusiness(pool, businessId),
  ]);
  const other = nonOperatingTotals(figures.non_operating);
  const register = registerTotals(assets, to, business.opening_date);
  const cash = figures.accounts.reduce((sum, account) => sum + account.balance, 0);
  const currentAssets = cash + figures.receivables + figures.inventory + register.prepaid;
  const fixedAssets = other.fixed_assets + register.fixedCost + register.accumulated;
  const totalAssets = currentAssets + fixedAssets;
  const totalLiabilities = figures.payables + other.loans;
  const openingAssets =
    figures.accounts.reduce((sum, account) => sum + account.opening_balance, 0) +
    figures.opening_stock +
    register.openingValue;
  const hasOpeningCapital = business.opening_capital !== null;
  const openingEquity = hasOpeningCapital ? business.opening_capital : openingAssets;
  const retainedEarnings =
    (hasOpeningCapital ? openingAssets - business.opening_capital : 0) + retained.net_profit;
  const equityBeforeAdjustment =
    openingEquity +
    other.paid_in_capital +
    other.drawings +
    retainedEarnings +
    currentYear.net_profit;
  const adjustment = totalAssets - totalLiabilities - equityBeforeAdjustment;
  const totalEquity = equityBeforeAdjustment + adjustment;
  const totals = {
    cash,
    receivables: figures.receivables,
    inventory: figures.inventory,
    prepaid_expenses: register.prepaid,
    current_assets: currentAssets,
    purchased_fixed_assets: other.fixed_assets,
    fixed_assets_cost: other.fixed_assets + register.fixedCost,
    accumulated_depreciation: register.accumulated,
    fixed_assets: fixedAssets,
    total_assets: totalAssets,
    payables: figures.payables,
    loans: other.loans,
    total_liabilities: totalLiabilities,
    opening_equity: openingEquity,
    paid_in_capital: other.paid_in_capital,
    drawings: other.drawings,
    retained_earnings: retainedEarnings,
    current_year_profit: currentYear.net_profit,
    adjustment,
    total_equity: totalEquity,
    total_liabilities_and_equity: totalLiabilities + totalEquity,
  };
  return {
    title: 'Neraca',
    subtitle: `Per ${formatDateLong(to)}`,
    basis: ACCRUAL_BASIS,
    as_of: to,
    sections: balanceSheetSections(
      figures.accounts,
      totals,
      register,
      hasOpeningCapital ? business.capital_name || 'Modal Pemilik' : 'Modal Awal',
    ),
    notes: balanceSheetNotes(totals, periodStart, other.has_financing, {
      purchasedFixedAssets: other.fixed_assets,
      hasRegister: assets.length > 0,
      openingDate: business.opening_date,
      hasOpeningCapital,
    }),
    totals,
    is_empty: Object.values(totals).every((value) => value === 0),
  };
}

/** "Modal Bapak Candra" → "Modal Awal Bapak Candra", like the Zahir statement. */
const openingCapitalLabel = (name) =>
  /^Modal\s+/i.test(name) ? name.replace(/^Modal\s+/i, 'Modal Awal ') : `${name} Awal`;

/*
 * Statement of changes in equity for a range, laid out like the Zahir workbook: owner capital
 * at the start, then retained earnings at the start, profit and drawings of the range as the
 * additions. Both ends come from the balance sheet, so the closing figure is its total equity.
 */
async function equityChanges(businessId, { from, to }) {
  const [start, end, period, business] = await Promise.all([
    balanceSheet(businessId, { to: addDays(from, -1) }),
    balanceSheet(businessId, { to }),
    profitLossFigures(businessId, from, to),
    getBusiness(pool, businessId),
  ]);
  const before = start.totals;
  const after = end.totals;
  const openingCapital = before.opening_equity + before.paid_in_capital;
  const openingRetained = before.total_equity - openingCapital;
  const paidIn = after.paid_in_capital - before.paid_in_capital;
  const drawings = after.drawings - before.drawings;
  const additions = after.total_equity - openingCapital;
  // Whatever single-entry books cannot place (see Penyesuaian Saldo on the balance sheet).
  const adjustment = additions - openingRetained - period.net_profit - paidIn - drawings;
  const capitalName =
    business.opening_capital !== null ? business.capital_name || 'Modal Pemilik' : 'Modal';
  const ownerName = capitalName.replace(/^Modal\s+/i, '');
  const line = (label, amount) => ({ label, amount, indent: true });
  const total = (label, amount, double = false) => ({ label, amount, emphasis: true, double });
  const totals = {
    opening_capital: openingCapital,
    opening_retained_earnings: openingRetained,
    net_profit: period.net_profit,
    paid_in_capital: paidIn,
    drawings,
    adjustment,
    total_additions: additions,
    closing_equity: after.total_equity,
  };
  return {
    title: 'Laporan Perubahan Ekuitas',
    subtitle: periodLabel(from, to),
    basis: ACCRUAL_BASIS,
    columns: LABEL_AMOUNT_COLUMNS,
    rows: [
      { label: openingCapitalLabel(capitalName), amount: openingCapital, emphasis: true },
      line('Saldo Laba Awal', openingRetained),
      line('Laba Bersih Periode Ini', period.net_profit),
      ...(paidIn !== 0 ? [line('Modal Disetor', paidIn)] : []),
      line('Prive', drawings),
      ...(adjustment !== 0 ? [line('Penyesuaian Saldo', adjustment)] : []),
      total('Penambahan Modal', additions),
      total(
        capitalName === 'Modal' ? 'Modal Akhir' : `Modal Akhir ${ownerName}`,
        after.total_equity,
        true,
      ),
    ],
    notes: [
      `Saldo Laba Awal adalah laba yang terkumpul sampai ${formatDateLong(addDays(from, -1))}, termasuk laba sebelum saldo awal.`,
      'Modal Akhir sama dengan Total Modal di neraca pada tanggal akhir periode.',
    ],
    totals,
    is_empty: Object.values(totals).every((value) => value === 0),
  };
}

export const REPORTS = {
  'balance-sheet': balanceSheet,
  'profit-loss': profitLoss,
  'equity-changes': equityChanges,
  'cash-flow': cashFlow,
  'sales-by-product': salesByProduct,
  'expense-by-category': expenseByCategory,
};

export const runReport = (actor, name, query) => REPORTS[name](actor.business_id, query);

/** Most reports are one table; Arus Kas has several, each with its own columns. */
function sectionsOf(table) {
  return table.sections ?? [{ columns: table.columns, rows: table.rows }];
}

function csvFile(table, baseName) {
  const lines = [];
  sectionsOf(table).forEach((section, index) => {
    if (index > 0) lines.push([]);
    if (section.title) lines.push([section.title]);
    lines.push(section.columns.map((column) => column.label));
    for (const row of section.rows) {
      lines.push(section.columns.map((column) => row[column.key] ?? ''));
    }
  });
  const [headers, ...rows] = lines;
  return {
    filename: `${baseName}.csv`,
    contentType: 'text/csv; charset=utf-8',
    buffer: Buffer.from(toCsv(headers, rows), 'utf8'),
  };
}

const XLSX_ACCOUNTING = '"Rp"#,##0;("Rp"#,##0)';
const XLSX_HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0EEEC' } };

function addXlsxRow(sheet, section, row) {
  const added = sheet.addRow(section.columns.map((column) => row[column.key] ?? null));
  if (row.emphasis || row.heading) added.font = { bold: true };
  const indent = row.indent === true ? 1 : row.indent || 0;
  if (indent) added.getCell(1).alignment = { indent };
  section.columns.forEach((column, index) => {
    const cell = added.getCell(index + 1);
    if (column.money) cell.numFmt = XLSX_ACCOUNTING;
    if (column.numeric) cell.alignment = { horizontal: 'right' };
    if (row.emphasis) {
      cell.border = {
        top: { style: 'thin' },
        ...(row.double ? { bottom: { style: 'double' } } : {}),
      };
    }
  });
}

const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** One report on its own sheet; the sheet name defaults to the report title. */
function writeXlsxSheet(workbook, table, meta, sheetName = table.title) {
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31));
  sheet.addRow([meta.businessName]).font = { bold: true };
  sheet.addRow([table.title]).font = { bold: true, size: 14 };
  sheet.addRow([table.subtitle]);
  sheet.addRow([table.basis]);
  for (const section of sectionsOf(table)) {
    sheet.addRow([]);
    if (section.title) sheet.addRow([section.title]).font = { bold: true };
    const header = sheet.addRow(section.columns.map((column) => column.label));
    header.font = { bold: true };
    section.columns.forEach((column, index) => {
      const cell = header.getCell(index + 1);
      cell.fill = XLSX_HEADER_FILL;
      if (column.numeric) cell.alignment = { horizontal: 'right' };
    });
    for (const row of section.rows) addXlsxRow(sheet, section, row);
  }
  for (const note of table.notes ?? []) {
    if (note === table.notes[0]) sheet.addRow([]);
    sheet.addRow([note]);
  }
  sheet.addRow([]);
  sheet.addRow([`Dicetak ${meta.printedAt} oleh ${meta.printedBy}`]);
  const columnCount = Math.max(...sectionsOf(table).map((section) => section.columns.length));
  for (let index = 1; index <= columnCount; index += 1) {
    sheet.getColumn(index).width = index === 1 ? 34 : 18;
  }
}

async function xlsxFile(table, baseName, meta) {
  const workbook = new ExcelJS.Workbook();
  writeXlsxSheet(workbook, table, meta);
  return {
    filename: `${baseName}.xlsx`,
    contentType: XLSX_CONTENT_TYPE,
    buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
  };
}

async function pdfFile(table, baseName, meta) {
  return {
    filename: `${baseName}.pdf`,
    contentType: 'application/pdf',
    buffer: await reportPdf({ ...table, sections: sectionsOf(table) }, meta),
  };
}

const EXPORTERS = { csv: csvFile, xlsx: xlsxFile, pdf: pdfFile };

const exportMeta = (actor) => ({
  businessName: actor.business_name,
  printedBy: actor.name,
  printedAt: formatPrintedAt(new Date()),
});

/*
 * The three statements for one range in one file, so they reconcile: the balance sheet
 * is as of `to`, profit and cash flow cover `from` to `to`.
 */
const STATEMENTS = [
  { name: 'balance-sheet', sheet: 'Neraca' },
  { name: 'profit-loss', sheet: 'Laba Rugi' },
  { name: 'equity-changes', sheet: 'Perubahan Ekuitas' },
  { name: 'cash-flow', sheet: 'Arus Kas' },
];

export async function exportFinancialStatements(actor, { from, to, format }) {
  const tables = await Promise.all(
    STATEMENTS.map((statement) => runReport(actor, statement.name, { from, to })),
  );
  const [balance] = tables;
  if (from !== monthStart(to)) {
    balance.notes.push(
      `Periode laporan ini dimulai ${formatDateLong(from)}, jadi Laba Tahun Berjalan di neraca (sejak ${formatDateLong(monthStart(to))}) bisa berbeda dengan laba bersih di laporan laba rugi.`,
    );
  }
  const meta = exportMeta(actor);
  const baseName = `laporan-keuangan_${from}_${to}`;
  if (format === 'pdf') {
    return {
      filename: `${baseName}.pdf`,
      contentType: 'application/pdf',
      buffer: await reportsPdf(
        tables.map((table) => ({ ...table, sections: sectionsOf(table) })),
        meta,
        'Laporan Keuangan',
      ),
    };
  }
  const workbook = new ExcelJS.Workbook();
  tables.forEach((table, index) => writeXlsxSheet(workbook, table, meta, STATEMENTS[index].sheet));
  return {
    filename: `${baseName}.xlsx`,
    contentType: XLSX_CONTENT_TYPE,
    buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
  };
}

/** The file is built from the same table object the screen shows, so totals cannot differ. */
export async function exportReport(actor, name, query) {
  const table = await runReport(actor, name, query);
  const meta = exportMeta(actor);
  // A balance sheet is one date, so its file is named by that date alone.
  const period = table.as_of ?? `${query.from}_${query.to}`;
  return EXPORTERS[query.format](table, `${name}_${period}`, meta);
}
