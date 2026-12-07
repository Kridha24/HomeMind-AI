import { prisma } from '../../../repositories/db';
import { canViewHouseholdFinancials } from '../../../utils/permissions';
import { redis, buildCacheKey } from '../../../infrastructure/redis/redisClient';

export interface MonthlyFinancialSnapshot {
  yearMonth: string;
  label: string;
  totalExpenses: number;
  expenseCount: number;
  totalIncome: number;
  incomeCount: number;
  netSavings: number;
  categoryBreakdown: Record<string, number>;
  topExpenses: Array<{ title: string; amount: number; category: string; date: string }>;
}

export interface HouseholdAIContext {
  userName: string;
  householdName: string;
  currencySymbol: string;
  currencyCode: string;
  currentDateIso: string;
  currentMonthLabel: string;
  lastMonthLabel: string;
  todayExpenses: number;
  thisWeekExpenses: number;
  monthlyIncome: number;
  monthlyExpenses: number;
  monthlySavings: number;
  allTimeExpenses: number;
  allTimeIncome: number;
  monthlyHistory: MonthlyFinancialSnapshot[];
  unpaidBillsTotal: number;
  unpaidBills: Array<{ title: string; amount: number; dueDate: string; category: string }>;
  pendingTasks: Array<{ id: string; title: string; priority: string; dueDate: string }>;
  lowStockGroceries: Array<{ name: string; quantity: number; unit: string }>;
  todayRecentExpenses: Array<{ title: string; amount: number; category: string }>;
  recentExpenses: Array<{ title: string; amount: number; category: string; date: string }>;
  monthlyCategoryBreakdown: Record<string, number>;
  familyMembers: Array<{ name: string; role: string }>;
  activeMemories: Array<{ type: string; content: string }>;
  appliancesCount: number;
  medicinesCount: number;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  INR: '₹',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  CAD: 'C$',
  AUD: 'A$',
  SGD: 'S$',
  AED: 'د.إ',
  SAR: '﷼',
  CHF: 'CHF',
  CNY: '¥',
};

export class ContextManager {
  static async getHouseholdContext(
    householdId: string,
    userId: string,
    userRole: string = 'OWNER'
  ): Promise<HouseholdAIContext> {
    const cacheKey = buildCacheKey('ai-context', householdId, userId, userRole);
    const cached = await redis.get<HouseholdAIContext>(cacheKey).catch(() => null);
    if (cached) return cached;

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const isFinancialOwner = canViewHouseholdFinancials(userRole);
    const isGuest = userRole === 'GUEST';

    const [
      user,
      household,
      settings,
      expenses,
      incomes,
      bills,
      groceries,
      tasks,
      members,
      memories,
      appliancesCount,
      medicinesCount,
    ] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId } }),
      prisma.household.findUnique({ where: { id: householdId } }),
      prisma.setting.findFirst({ where: { householdId, softDelete: false } }),
      isGuest
        ? Promise.resolve([])
        : prisma.expense.findMany({
            where: isFinancialOwner
              ? { householdId, softDelete: false }
              : { householdId, userId, softDelete: false },
          }),
      isFinancialOwner
        ? prisma.income.findMany({ where: { householdId, softDelete: false } })
        : Promise.resolve([]),
      isGuest
        ? Promise.resolve([])
        : prisma.bill.findMany({ where: { householdId, softDelete: false } }),
      prisma.groceryItem.findMany({ where: { householdId, softDelete: false } }),
      prisma.task.findMany({ where: { householdId, softDelete: false, status: 'PENDING' }, orderBy: { dueDate: 'asc' } }),
      prisma.user.findMany({ where: { householdId, isActive: true }, select: { name: true, role: true } }),
      prisma.aIMemory.findMany({ where: { householdId, userId, isActive: true }, select: { type: true, content: true } }),
      prisma.appliance.count({ where: { householdId, softDelete: false } }),
      prisma.medicine.count({ where: { householdId, softDelete: false } }),
    ]);

    const todayExpenses = expenses
      .filter((e) => new Date(e.date) >= startOfToday)
      .reduce((acc, curr) => acc + curr.amount, 0);

    const thisWeekExpenses = expenses
      .filter((e) => new Date(e.date) >= startOfWeek)
      .reduce((acc, curr) => acc + curr.amount, 0);

    const monthlyExpenses = expenses
      .filter((e) => new Date(e.date) >= startOfMonth)
      .reduce((acc, curr) => acc + curr.amount, 0);

    const monthlyIncome = incomes
      .filter((i) => new Date(i.date) >= startOfMonth)
      .reduce((acc, curr) => acc + curr.amount, 0);

    const unpaidBills = bills.filter((b) => b.status === 'UNPAID');
    const unpaidBillsTotal = unpaidBills.reduce((acc, curr) => acc + curr.amount, 0);

    const lowStockGroceries = groceries
      .filter((g) => g.quantity <= (g.minThreshold || 1))
      .map((g) => ({ name: g.name, quantity: g.quantity, unit: g.unit }));

    // Match the Prisma Setting default (INR) when a household has no Setting row yet.
    const currencyCode = settings?.currency || 'INR';
    const currencySymbol = CURRENCY_SYMBOLS[currencyCode] || '₹';

    const monthlyCategoryBreakdown: Record<string, number> = {};
    expenses
      .filter((e) => new Date(e.date) >= startOfMonth)
      .forEach((e) => {
        monthlyCategoryBreakdown[e.category] = (monthlyCategoryBreakdown[e.category] || 0) + e.amount;
      });

    const allTimeExpenses = expenses.reduce((acc, curr) => acc + curr.amount, 0);
    const allTimeIncome = incomes.reduce((acc, curr) => acc + curr.amount, 0);

    // Group historical expenses and incomes by YYYY-MM (reuses already-fetched rows, zero extra DB queries)
    const MONTH_NAMES = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];
    const currentMonthLabel = `${MONTH_NAMES[now.getMonth()]} ${now.getFullYear()}`;
    const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonthLabel = `${MONTH_NAMES[prevMonthDate.getMonth()]} ${prevMonthDate.getFullYear()}`;

    const monthBucketMap = new Map<
      string,
      {
        yearMonth: string;
        label: string;
        totalExpenses: number;
        expenseCount: number;
        totalIncome: number;
        incomeCount: number;
        categoryBreakdown: Record<string, number>;
        items: Array<{ title: string; amount: number; category: string; date: string }>;
      }
    >();

    const ensureBucket = (d: Date) => {
      const y = d.getFullYear();
      const m = d.getMonth();
      const ym = `${y}-${String(m + 1).padStart(2, '0')}`;
      let b = monthBucketMap.get(ym);
      if (!b) {
        b = {
          yearMonth: ym,
          label: `${MONTH_NAMES[m]} ${y}`,
          totalExpenses: 0,
          expenseCount: 0,
          totalIncome: 0,
          incomeCount: 0,
          categoryBreakdown: {},
          items: [],
        };
        monthBucketMap.set(ym, b);
      }
      return b;
    };

    for (const e of expenses) {
      const d = new Date(e.date);
      const b = ensureBucket(d);
      b.totalExpenses += e.amount;
      b.expenseCount += 1;
      b.categoryBreakdown[e.category] = (b.categoryBreakdown[e.category] || 0) + e.amount;
      b.items.push({
        title: e.title,
        amount: e.amount,
        category: e.category,
        date: d.toISOString().split('T')[0],
      });
    }

    for (const inc of incomes) {
      const d = new Date(inc.date);
      const b = ensureBucket(d);
      b.totalIncome += inc.amount;
      b.incomeCount += 1;
    }

    const monthlyHistory: MonthlyFinancialSnapshot[] = Array.from(monthBucketMap.values())
      .sort((a, b) => b.yearMonth.localeCompare(a.yearMonth))
      .slice(0, 12)
      .map((b) => ({
        yearMonth: b.yearMonth,
        label: b.label,
        totalExpenses: b.totalExpenses,
        expenseCount: b.expenseCount,
        totalIncome: b.totalIncome,
        incomeCount: b.incomeCount,
        netSavings: b.totalIncome - b.totalExpenses,
        categoryBreakdown: b.categoryBreakdown,
        topExpenses: b.items
          .sort((a, c) => c.amount - a.amount)
          .slice(0, 5),
      }));

    const recentExpenses = expenses
      .slice()
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 10)
      .map((e) => ({
        title: e.title,
        amount: e.amount,
        category: e.category,
        date: new Date(e.date).toISOString().split('T')[0],
      }));

    const ctxResult: HouseholdAIContext = {
      userName: user?.name || 'Household User',
      householdName: household?.name || 'HomeMind Household',
      currencySymbol,
      currencyCode,
      currentDateIso: now.toISOString().split('T')[0],
      currentMonthLabel,
      lastMonthLabel,
      todayExpenses,
      thisWeekExpenses,
      monthlyIncome,
      monthlyExpenses,
      monthlySavings: monthlyIncome - monthlyExpenses,
      allTimeExpenses,
      allTimeIncome,
      monthlyHistory,
      unpaidBillsTotal,
      unpaidBills: unpaidBills.map((b) => ({
        title: b.title,
        amount: b.amount,
        dueDate: b.dueDate.toISOString().split('T')[0],
        category: b.category,
      })),
      pendingTasks: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        priority: t.priority,
        dueDate: t.dueDate.toISOString().split('T')[0],
      })),
      lowStockGroceries,
      todayRecentExpenses: expenses
        .filter((e) => new Date(e.date) >= startOfToday)
        .map((e) => ({ title: e.title, amount: e.amount, category: e.category })),
      recentExpenses,
      monthlyCategoryBreakdown,
      familyMembers: members,
      activeMemories: memories,
      appliancesCount,
      medicinesCount,
    };

    await redis.set(cacheKey, ctxResult, 20).catch(() => {});
    return ctxResult;
  }

  static formatContextForPrompt(ctx: HouseholdAIContext): string {
    const memoryLines = ctx.activeMemories.length
      ? ctx.activeMemories.map((m) => `• [${m.type}]: ${m.content}`).join('\n')
      : 'None recorded yet.';

    const tasksList = ctx.pendingTasks.length
      ? ctx.pendingTasks.map((t) => `• [${t.priority}] ${t.title} (Due: ${t.dueDate})`).join('\n')
      : 'All tasks completed.';

    const billsList = ctx.unpaidBills.length
      ? ctx.unpaidBills.map((b) => `• ${b.title} (${b.category}): ${ctx.currencySymbol}${b.amount.toLocaleString()} (Due: ${b.dueDate})`).join('\n')
      : 'No unpaid bills.';

    const groceryList = ctx.lowStockGroceries.length
      ? ctx.lowStockGroceries.map((g) => `• ${g.name}: ${g.quantity} ${g.unit}`).join('\n')
      : 'All pantry items in sufficient stock.';

    return `
HOUSEHOLD TELEMETRY & LIVE STATE:
- User: ${ctx.userName}
- Household: ${ctx.householdName}
- Currency: ${ctx.currencySymbol} (${ctx.currencyCode})
- Financial Telemetry: Today's Expenses: ${ctx.currencySymbol}${ctx.todayExpenses.toLocaleString()} | This Week's Expenses: ${ctx.currencySymbol}${ctx.thisWeekExpenses.toLocaleString()} | Monthly Expenses: ${ctx.currencySymbol}${ctx.monthlyExpenses.toLocaleString()} | Monthly Income: ${ctx.currencySymbol}${ctx.monthlyIncome.toLocaleString()} | Net Savings: ${ctx.currencySymbol}${ctx.monthlySavings.toLocaleString()}
- Total Unpaid Dues: ${ctx.currencySymbol}${ctx.unpaidBillsTotal.toLocaleString()}
- Active Appliances: ${ctx.appliancesCount} | Active Prescriptions: ${ctx.medicinesCount}

PENDING TASKS:
${tasksList}

UNPAID BILLS:
${billsList}

LOW STOCK PANTRY ITEMS:
${groceryList}

AI MEMORIES & RULES:
${memoryLines}
`.trim();
  }
}
