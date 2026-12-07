import { Response } from 'express';
import { prisma } from '../repositories/db';
import { AuthenticatedRequest } from '../middleware/auth';
import { aiClient } from '../services/aiClient';
import { canViewHouseholdFinancials } from '../utils/permissions';

export const getAIForecasts = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const householdId = req.user?.householdId;
    if (!householdId) return res.status(400).json({ error: 'Household context missing' });

    // Fetch electricity and expense history
    const expenses = await prisma.expense.findMany({
      where: { householdId, category: 'Utilities' },
      take: 6,
      orderBy: { date: 'desc' }
    });

    const historical = expenses.map(e => e.amount);
    const forecastResult = await aiClient.forecastUtilityBill('Electricity', historical.length ? historical : [120, 135, 110, 145, 150]);

    res.json({ forecast: forecastResult });
  } catch (err: any) {
    console.error('[getAIForecasts] Error:', err.message);
    res.status(500).json({ error: 'Failed to generate AI forecast.' });
  }
};

export const scanReceiptOrPantry = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const householdId = req.user?.householdId;
    if (!householdId) return res.status(400).json({ error: 'Household context missing' });

    const { imageBase64, isShelf } = req.body;
    const result = await aiClient.parseReceiptOrShelf(imageBase64, isShelf);

    // Auto-ingest into inventory if items detected
    if (result.detected_items && Array.isArray(result.detected_items)) {
      for (const item of result.detected_items) {
        await prisma.groceryItem.create({
          data: {
            householdId,
            name: item.name,
            category: item.category || 'Household Items',
            quantity: parseFloat(item.quantity) || 1,
            unit: item.unit || 'pcs',
            expiryDate: new Date(Date.now() + (item.expiryDays || 7) * 24 * 60 * 60 * 1000)
          }
        });
      }
    }

    res.json({ result });
  } catch (err: any) {
    console.error('[scanReceiptOrPantry] Error:', err.message);
    res.status(500).json({ error: 'Failed to scan receipt or pantry image.' });
  }
};

export const getRecipeRecommendations = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const householdId = req.user?.householdId;
    if (!householdId) return res.status(400).json({ error: 'Household context missing' });

    const groceryItems = await prisma.groceryItem.findMany({
      where: { householdId, softDelete: false },
      select: { name: true }
    });

    const ingredientNames = groceryItems.map(g => g.name);
    const recipes = await aiClient.recommendRecipes(ingredientNames);

    res.json({ recipes });
  } catch (err: any) {
    console.error('[getRecipeRecommendations] Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch recipe recommendations.' });
  }
};

export const chatWithAI = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const householdId = req.user?.householdId;
    const userId = req.user?.userId;
    if (!householdId) return res.status(400).json({ error: 'Household context missing' });

    const { query } = req.body;

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const startOfWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const in7Days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const isFinancialOwner = canViewHouseholdFinancials(req.user?.role);
    const isGuest = req.user?.role === 'GUEST';

    const [
      user,
      household,
      expenses,
      incomes,
      allBills,
      allGroceries,
      allTasks,
      appliances,
      medicines,
      settings
    ] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId } }),
      prisma.household.findUnique({ where: { id: householdId } }),
      isGuest
        ? Promise.resolve([])
        : prisma.expense.findMany({
            where: isFinancialOwner ? { householdId, softDelete: false } : { householdId, userId, softDelete: false },
            orderBy: { date: 'desc' },
          }),
      isFinancialOwner
        ? prisma.income.findMany({ where: { householdId, softDelete: false }, orderBy: { date: 'desc' } })
        : Promise.resolve([]),
      isGuest
        ? Promise.resolve([])
        : prisma.bill.findMany({ where: { householdId, softDelete: false }, orderBy: { dueDate: 'asc' } }),
      prisma.groceryItem.findMany({ where: { householdId, softDelete: false } }),
      prisma.task.findMany({ where: { householdId, softDelete: false } }),
      prisma.appliance.findMany({ where: { householdId, softDelete: false } }),
      prisma.medicine.findMany({ where: { householdId, softDelete: false } }),
      prisma.setting.findFirst({ where: { householdId, softDelete: false } })
    ]);

    // Live Metrics Calculations (Daily, Weekly, Monthly, Lifetime)
    const todayExpensesItems = expenses.filter(e => new Date(e.date) >= startOfToday);
    const todayExpenses = todayExpensesItems.reduce((acc, curr) => acc + curr.amount, 0);

    const yesterdayExpensesItems = expenses.filter(e => {
      const d = new Date(e.date);
      return d >= startOfYesterday && d < startOfToday;
    });
    const yesterdayExpenses = yesterdayExpensesItems.reduce((acc, curr) => acc + curr.amount, 0);

    const weekExpensesItems = expenses.filter(e => new Date(e.date) >= startOfWeek);
    const thisWeekExpenses = weekExpensesItems.reduce((acc, curr) => acc + curr.amount, 0);

    const monthlyExpenses = expenses
      .filter(e => new Date(e.date) >= startOfMonth)
      .reduce((acc, curr) => acc + curr.amount, 0);

    const monthlyIncome = incomes
      .filter(i => new Date(i.date) >= startOfMonth)
      .reduce((acc, curr) => acc + curr.amount, 0);

    const overallExpenses = expenses.reduce((acc, curr) => acc + curr.amount, 0);
    const overallIncome = incomes.reduce((acc, curr) => acc + curr.amount, 0);

    // Expense Category Summary
    const categoryMap: Record<string, number> = {};
    expenses.forEach(e => {
      categoryMap[e.category] = (categoryMap[e.category] || 0) + e.amount;
    });

    const unpaidBills = allBills.filter(b => b.status === 'UNPAID');
    const paidBills = allBills.filter(b => b.status === 'PAID');
    const lowStockGroceries = allGroceries.filter(g => g.quantity <= (g.minThreshold || 1));
    const expiringGroceries = allGroceries.filter(g => g.expiryDate && new Date(g.expiryDate) <= in7Days && new Date(g.expiryDate) >= now);
    const pendingTasks = allTasks.filter(t => t.status === 'PENDING');
    const completedTasks = allTasks.filter(t => t.status === 'COMPLETED');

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

    const currencyCode = settings?.currency || 'INR';
    const currencySymbol = CURRENCY_SYMBOLS[currencyCode] || '₹';

    const context = {
      userName: user?.name || 'User',
      householdName: household?.name || 'My Household',
      currencySymbol,
      currency: currencyCode,
      todayExpenses,
      todayExpensesCount: todayExpensesItems.length,
      todayExpensesList: todayExpensesItems.map(e => ({
        title: e.title,
        amount: e.amount,
        category: e.category,
        time: new Date(e.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      })),
      yesterdayExpenses,
      yesterdayExpensesCount: yesterdayExpensesItems.length,
      thisWeekExpenses,
      monthlyIncome,
      monthlyExpenses,
      monthlySavings: monthlyIncome - monthlyExpenses,
      overallIncome,
      overallExpenses,
      overallSavings: overallIncome - overallExpenses,
      expensesCount: expenses.length,
      incomesCount: incomes.length,
      recentExpenses: expenses.slice(0, 5).map(e => ({
        title: e.title,
        amount: e.amount,
        category: e.category,
        date: new Date(e.date).toLocaleDateString()
      })),
      categoryBreakdown: categoryMap,
      unpaidBills: unpaidBills.map(b => ({
        title: b.title,
        amount: b.amount,
        category: b.category,
        dueDate: new Date(b.dueDate).toLocaleDateString()
      })),
      unpaidBillsTotal: unpaidBills.reduce((acc, curr) => acc + curr.amount, 0),
      paidBillsCount: paidBills.length,
      groceriesCount: allGroceries.length,
      allGroceries: allGroceries.map(g => g.name),
      lowStockItems: lowStockGroceries.map(g => `${g.name} (${g.quantity} ${g.unit})`),
      expiringItems: expiringGroceries.map(g => `${g.name} (exp: ${new Date(g.expiryDate!).toLocaleDateString()})`),
      appliances: appliances.map(a => ({ name: a.name, brand: a.brand })),
      pendingTasks: pendingTasks.map(t => t.title),
      completedTasksCount: completedTasks.length,
      medicines: medicines.map(m => ({ name: m.name, dosage: m.dosage }))
    };

    const response = await aiClient.processChatQuery(query, context);
    res.json(response);
  } catch (err: any) {
    console.error('[chatWithAI] Error:', err.message);
    res.status(500).json({ error: 'AI chat service is temporarily unavailable.' });
  }
};
