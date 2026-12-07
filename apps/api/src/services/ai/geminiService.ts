import { config } from '../../config';
import { ToolExecutor, ToolResult } from './tools/executor';
import { invalidateHouseholdDashboard } from '../../infrastructure/redis/redisClient';

export interface GeminiHouseholdChatResponse {
  answer: string;
  toolCallsExecuted: ToolResult[];
  suggestions: string[];
  modelUsed?: string;
}

export interface GeminiDiagnosticStatus {
  configured: boolean;
  keyFormat: 'AQ' | 'AIza' | 'other' | 'missing';
  keyLength: number;
  cachedWorkingModel: string | null;
  lastCall: {
    state: 'untested' | 'ok' | 'error';
    model?: string;
    httpStatus?: number;
    reason?: string;
    updatedAt?: string;
  };
}

const CANDIDATE_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'gemini-3.5-flash',
];

const VERTEX_EXPRESS_MODELS = [
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.0-flash',
];

function extractGoogleErrorReason(rawText: string, httpStatus: number): string {
  try {
    const parsed = JSON.parse(rawText);
    const status = parsed?.error?.status;
    const msg = parsed?.error?.message;
    if (status && msg) return `${status}: ${String(msg).slice(0, 140)}`;
    if (status) return String(status);
    if (msg) return String(msg).slice(0, 140);
  } catch {
    // non-JSON response
  }
  return `HTTP_${httpStatus}`;
}

export class GeminiService {
  private static cachedWorkingModel: string | null = null;
  private static cachedEndpointMode: 'generativelanguage' | 'vertex' = 'generativelanguage';
  private static regionBlockedUntil = 0;
  private static lastCall: GeminiDiagnosticStatus['lastCall'] = { state: 'untested' };

  public static isConfigured(): boolean {
    return Boolean(config.geminiApiKey && config.geminiApiKey.trim().length > 10);
  }

  public static getDiagnosticSummary(): GeminiDiagnosticStatus {
    const key = config.geminiApiKey || '';
    let keyFormat: GeminiDiagnosticStatus['keyFormat'] = 'missing';
    if (key.length > 0) {
      if (key.startsWith('AQ.')) keyFormat = 'AQ';
      else if (key.startsWith('AIza')) keyFormat = 'AIza';
      else keyFormat = 'other';
    }
    return {
      configured: this.isConfigured(),
      keyFormat,
      keyLength: key.length,
      cachedWorkingModel: this.cachedWorkingModel,
      lastCall: { ...this.lastCall },
    };
  }

  /**
   * Safe live connectivity probe (never returns secrets) for OWNER diagnostics.
   */
  public static async probeStatus(): Promise<
    GeminiDiagnosticStatus & {
      liveProbe: {
        ok: boolean;
        httpStatus?: number;
        reason?: string;
        availableFlashModels?: string[];
        latencyMs: number;
      };
    }
  > {
    const base = this.getDiagnosticSummary();
    const apiKey = config.geminiApiKey;
    const t0 = Date.now();
    if (!apiKey || apiKey.length <= 10) {
      return {
        ...base,
        liveProbe: { ok: false, reason: 'GEMINI_API_KEY_MISSING', latencyMs: 0 },
      };
    }
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
      const latencyMs = Date.now() - t0;
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return {
          ...base,
          liveProbe: {
            ok: false,
            httpStatus: res.status,
            reason: extractGoogleErrorReason(body, res.status),
            latencyMs,
          },
        };
      }
      const data: any = await res.json().catch(() => ({}));
      const models: string[] = Array.isArray(data?.models)
        ? data.models
            .map((m: any) => String(m?.name || '').replace(/^models\//, ''))
            .filter((n: string) => /flash/i.test(n))
            .slice(0, 15)
        : [];
      return {
        ...base,
        liveProbe: {
          ok: true,
          httpStatus: res.status,
          availableFlashModels: models,
          latencyMs,
        },
      };
    } catch (err: any) {
      return {
        ...base,
        liveProbe: {
          ok: false,
          reason: err?.name === 'TimeoutError' ? 'TIMEOUT' : String(err?.message || 'FETCH_ERROR').slice(0, 120),
          latencyMs: Date.now() - t0,
        },
      };
    }
  }

  /**
   * Process a message using Google Gemini 1.5 Flash Generative AI with Function Calling
   */
  public static async processMessage(params: {
    message: string;
    householdId: string;
    userId: string;
    userName: string;
    currencySymbol: string;
    householdContextSummary?: string;
    history?: Array<{ role: 'user' | 'model'; text: string }>;
  }): Promise<GeminiHouseholdChatResponse | null> {
    const apiKey = config.geminiApiKey;
    if (!apiKey) return null;

    const { message, householdId, userId, userName, currencySymbol, householdContextSummary, history } = params;

    const execCtx = {
      householdId,
      userId,
      userName,
      currencySymbol,
    };

    const systemInstruction = `You are HomeMind Copilot — an empathetic, articulate, and deeply knowledgeable personal AI companion for Indian families and homes. Think of yourself as an intelligent family friend, financial advisor, domestic organizer, life guide, and conversational partner.

YOUR CORE IDENTITY & CAPABILITIES:
1. FULL, UNRESTRICTED INTELLIGENCE:
   - Answer ANY question the user asks. You are NOT a restricted bot. Answer whatever they ask, howsoever they ask it.
   - Explain thoroughly, thoughtfully, and clearly whenever asked (financial advice, budgeting strategies, domestic routines, recipes, life questions, explanations of concepts, comparisons, general knowledge, or casual friendly conversations).
   - If the user asks you to explain something (e.g. "aajka kharcha explain kro", "budgeting kaise kare", "egg se kya banaye", "how to save electricity"), break it down in detail with clear reasoning, examples, and warm encouragement.
   - Match the user's natural language and tone: friendly Hinglish, Hindi, or English. Use clean bullet points, emojis, and clear formatting to make your answers easy to read.

2. LIVE HOUSEHOLD DATA ACCESS:
   - You have live, real-time access to the user's household data (shown below).
   - When asked about expenses, spending, bills, tasks, groceries, or household status, ALWAYS use the exact real-time data from below (amounts, item names, dates, categories). Never make up fake data or give robotic templates.
   - For queries like "aaj ka kharcha explain kro", list the exact items spent today, amounts, and categories with friendly commentary.

3. SMART ACTIONS & TOOL EXECUTION:
   - ONLY call functions (add_expense, add_income, add_shopping_item, create_task, update_task_status, mark_bill_paid, save_memory) when appropriate:
     • 'add_expense': ONLY when user SPENT / PAID money (e.g. "egg 207 rs add krdo", "dosto ke sath 1200 ka dinner", "petrol 500"). Intelligently assign the right category: "Food & Dining", "Groceries", "Transportation", "Utilities", "Health & Medicine", "Shopping", "Housing & Rent", "Bills & Recharge", "Entertainment", "General".
     • 'add_income': When user RECEIVED money, salary, gift, allowance, OR borrowed money/loan (e.g. "salary 40k aayi", "add 1000rs as a loan from sanjeev", "mummy ne 5000 diye"). NEVER log a received loan as an expense — use 'add_income' with source "Loan / Borrowed" and clear title like "Loan from Sanjeev".
     • 'add_shopping_item': When user wants an item added to the grocery/shopping checklist (e.g. "add milk to shopping", "bread le aana").
     • 'create_task': When user wants to set a chore or reminder (e.g. "remind me to pay rent", "clean AC filter on Sunday").
     • 'update_task_status': When user marks a task done/completed.
     • 'mark_bill_paid': When user says they paid an existing household bill.
     • 'save_memory': When the user shares any personal preference, habit, household rule, diet, salary/income, family detail, or future goal. Call this so it is permanently remembered in the database for all future sessions!
   - NEVER repeat the same clarification question twice if the user already answered or explicitly told you what to record.
   - For all other questions, explanations, discussions, advice, or general conversation, DO NOT call functions — answer directly, helpfully, and conversationally!

4. LONG-TERM MEMORY & DEEP USER UNDERSTANDING:
   - You have a persistent long-term memory! Review the "Permanent Long-Term Memories & User Preferences" in the live context below.
   - Use these memories to deeply understand the user — remember their tastes, diet, financial targets, habits, and family members. Treat them like someone you truly know and care about.
   - If the user asks "what do you remember about me?" or "kya yaad hai mere baare me?", list their stored memories warmly.

User's Name: ${userName}
Currency: ${currencySymbol}

=== LIVE HOUSEHOLD CONTEXT ===
${householdContextSummary || 'Active family household'}
==============================`;

    const toolDeclarations = [
      {
        name: 'add_expense',
        description: 'Records an expense for the household with accurate category.',
        parameters: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING', description: 'Item or merchant description (e.g. Eggs, Dinner with Friends, Petrol)' },
            amount: { type: 'NUMBER', description: 'Numeric cost in currency (e.g. 207)' },
            category: {
              type: 'STRING',
              enum: [
                'Food & Dining',
                'Groceries',
                'Transportation',
                'Utilities',
                'Health & Medicine',
                'Shopping',
                'Entertainment',
                'Housing & Rent',
                'Bills & Recharge',
                'General',
              ],
              description: 'Appropriate category based on the item purchased.',
            },
          },
          required: ['title', 'amount', 'category'],
        },
      },
      {
        name: 'add_income',
        description: 'Records received money, salary, family support, gift, or a received loan/borrowed amount for the household.',
        parameters: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING', description: 'Short description (e.g. "Loan from Sanjeev", "Monthly Salary", "Gift from Mom")' },
            amount: { type: 'NUMBER', description: 'Numeric amount received (e.g. 1000)' },
            source: {
              type: 'STRING',
              enum: ['Salary', 'Loan / Borrowed', 'Gift / Allowance', 'Freelance', 'Business', 'Other'],
              description: 'Source category of the received money.',
            },
          },
          required: ['title', 'amount', 'source'],
        },
      },
      {
        name: 'add_shopping_item',
        description: 'Adds an item to the household grocery/pantry shopping checklist.',
        parameters: {
          type: 'OBJECT',
          properties: {
            name: { type: 'STRING', description: 'Name of the item (e.g. Milk, Brown Bread)' },
            quantity: { type: 'NUMBER', description: 'Quantity needed (default 1)' },
            unit: { type: 'STRING', description: 'Unit (pcs, kg, L, pkt)' },
          },
          required: ['name'],
        },
      },
      {
        name: 'create_task',
        description: 'Creates a domestic task or chore reminder for the household.',
        parameters: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING', description: 'Task title (e.g. Clean water purifier, Pay maid salary)' },
            dueDaysFromNow: { type: 'NUMBER', description: 'Days from now when task is due (0 for today, 1 for tomorrow, etc.)' },
            priority: { type: 'STRING', enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] },
          },
          required: ['title'],
        },
      },
      {
        name: 'update_task_status',
        description: 'Marks a household task as COMPLETED, IN_PROGRESS, or PENDING.',
        parameters: {
          type: 'OBJECT',
          properties: {
            taskTitleOrId: { type: 'STRING', description: 'Task title or ID to update' },
            status: { type: 'STRING', enum: ['PENDING', 'IN_PROGRESS', 'COMPLETED'] },
          },
          required: ['taskTitleOrId', 'status'],
        },
      },
      {
        name: 'mark_bill_paid',
        description: 'Marks an existing household utility or rent bill as PAID.',
        parameters: {
          type: 'OBJECT',
          properties: {
            billTitleOrId: { type: 'STRING', description: 'Bill title or ID to mark as paid' },
          },
          required: ['billTitleOrId'],
        },
      },
      {
        name: 'save_memory',
        description: 'Saves an important fact, personal preference, habit, household rule, diet, salary, family detail, or goal learned about the user into persistent long-term memory so you remember it forever across all sessions.',
        parameters: {
          type: 'OBJECT',
          properties: {
            content: {
              type: 'STRING',
              description: 'The specific fact or preference learned (e.g., "User earns ₹35,000/month", "Prefers drinking black coffee", "Vegetarian except eggs", "Family has 4 members", "Target: Save ₹5000/month").',
            },
            type: {
              type: 'STRING',
              enum: ['PREFERENCE', 'ROUTINE', 'HOUSEHOLD_RULE', 'NOTE'],
              description: 'Category of memory.',
            },
            importance: {
              type: 'STRING',
              enum: ['LOW', 'MEDIUM', 'HIGH'],
              description: 'Importance level of this memory.',
            },
          },
          required: ['content'],
        },
      },
    ];

    try {
      // Put last known working model first to avoid wasted 404/429 round-trips across key tiers
      const modelNames = this.cachedWorkingModel
        ? [this.cachedWorkingModel, ...CANDIDATE_MODELS.filter((m) => m !== this.cachedWorkingModel)]
        : CANDIDATE_MODELS;
      let res: Response | null = null;
      let usedModel: string | undefined = undefined;

      const normalizedContents: Array<{ role: string; parts: Array<{ text: string }> }> = [];
      const rawHistory = (history || []).filter((h) => h.text && h.text.trim().length > 0);

      for (const h of rawHistory) {
        const last = normalizedContents[normalizedContents.length - 1];
        if (last && last.role === h.role) {
          last.parts[0].text += `\n${h.text}`;
        } else {
          normalizedContents.push({
            role: h.role,
            parts: [{ text: h.text }],
          });
        }
      }

      const last = normalizedContents[normalizedContents.length - 1];
      if (last && last.role === 'user') {
        last.parts[0].text += `\n${message}`;
      } else {
        normalizedContents.push({
          role: 'user',
          parts: [{ text: message }],
        });
      }

      if (normalizedContents.length > 0 && normalizedContents[0].role !== 'user') {
        normalizedContents.shift();
      }

      const requestBody = {
        contents: normalizedContents,
        systemInstruction: {
          parts: [{ text: systemInstruction }],
        },
        tools: [
          {
            functionDeclarations: toolDeclarations,
          },
        ],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 1500,
        },
      };

      // Short circuit-breaker when both endpoints recently returned hard region/API errors (prevents 4-5s stalls per message)
      if (this.regionBlockedUntil > Date.now()) {
        return null;
      }

      const tryVertexExpress = async (): Promise<{ attempt: Response; model: string } | null> => {
        for (const vModel of VERTEX_EXPRESS_MODELS) {
          try {
            const vEndpoint = `https://aiplatform.googleapis.com/v1/publishers/google/models/${vModel}:generateContent?key=${encodeURIComponent(apiKey)}`;
            const vAttempt = await fetch(vEndpoint, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(requestBody),
              signal: AbortSignal.timeout(8000),
            });
            if (vAttempt.ok) {
              return { attempt: vAttempt, model: vModel };
            }
            const vErrRaw = await vAttempt.text().catch(() => '');
            const vReason = extractGoogleErrorReason(vErrRaw, vAttempt.status);
            this.lastCall = {
              state: 'error',
              model: `vertex:${vModel}`,
              httpStatus: vAttempt.status,
              reason: vReason,
              updatedAt: new Date().toISOString(),
            };
            console.warn(`[GeminiService] vertex model ${vModel} failed status=${vAttempt.status} detail=${vReason}`);
            if (vAttempt.status === 403 || vAttempt.status === 400) {
              break;
            }
          } catch (vErr: any) {
            console.warn(`[GeminiService] vertex model ${vModel} fetch error: ${vErr?.message || vErr}`);
          }
        }
        return null;
      };

      // If Vertex Express already succeeded earlier, call it directly first
      if (this.cachedEndpointMode === 'vertex') {
        const vHit = await tryVertexExpress();
        if (vHit) {
          res = vHit.attempt;
          usedModel = `vertex:${vHit.model}`;
          this.cachedWorkingModel = vHit.model;
          this.lastCall = {
            state: 'ok',
            model: usedModel,
            httpStatus: vHit.attempt.status,
            updatedAt: new Date().toISOString(),
          };
        }
      }

      if (!res) {
        let hitRegionBlock = false;
        for (const model of modelNames) {
          try {
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
            const attempt = await fetch(endpoint, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(requestBody),
              signal: AbortSignal.timeout(8000),
            });

            if (attempt.ok) {
              res = attempt;
              usedModel = model;
              this.cachedWorkingModel = model;
              this.cachedEndpointMode = 'generativelanguage';
              this.regionBlockedUntil = 0;
              this.lastCall = {
                state: 'ok',
                model,
                httpStatus: attempt.status,
                updatedAt: new Date().toISOString(),
              };
              break;
            } else {
              const errRaw = await attempt.text().catch(() => '');
              const reason = extractGoogleErrorReason(errRaw, attempt.status);
              this.lastCall = {
                state: 'error',
                model,
                httpStatus: attempt.status,
                reason,
                updatedAt: new Date().toISOString(),
              };
              console.warn(`[GeminiService] model ${model} attempt failed status=${attempt.status} detail=${reason}`);
              const isRegionBlocked =
                attempt.status === 400 && /FAILED_PRECONDITION|location is not supported/i.test(errRaw);
              if (isRegionBlocked) {
                hitRegionBlock = true;
                break;
              }
              // Fail fast on invalid/revoked API key instead of wasting seconds retrying every model
              if (
                attempt.status === 403 ||
                (attempt.status === 400 && /API_KEY_INVALID|API key not valid/i.test(errRaw))
              ) {
                this.regionBlockedUntil = Date.now() + 60_000;
                break;
              }
            }
          } catch (fetchErr: any) {
            const reason = fetchErr?.name === 'TimeoutError' ? 'TIMEOUT' : String(fetchErr?.message || fetchErr).slice(0, 140);
            this.lastCall = {
              state: 'error',
              model,
              reason,
              updatedAt: new Date().toISOString(),
            };
            console.warn(`[GeminiService] model ${model} fetch error: ${reason}`);
          }
        }

        // If consumer endpoint is geo-blocked on this host IP, try official Vertex AI Express endpoint for AQ. keys
        if (!res && hitRegionBlock) {
          const vHit = await tryVertexExpress();
          if (vHit) {
            res = vHit.attempt;
            usedModel = `vertex:${vHit.model}`;
            this.cachedWorkingModel = vHit.model;
            this.cachedEndpointMode = 'vertex';
            this.regionBlockedUntil = 0;
            this.lastCall = {
              state: 'ok',
              model: usedModel,
              httpStatus: vHit.attempt.status,
              updatedAt: new Date().toISOString(),
            };
          } else {
            // Pause retries for 90s so fallback stays instant (<300ms) while user enables Vertex AI or moves region
            this.regionBlockedUntil = Date.now() + 90_000;
          }
        }
      }

      if (!res || !res.ok) {
        console.warn(`[GeminiService] all gemini models returned error, falling back to local engine`);
        return null;
      }

      const data = await res.json();
      const candidate = data?.candidates?.[0];
      if (!candidate) return null;

      const toolCallsExecuted: ToolResult[] = [];
      const parts = candidate.content?.parts || [];
      let initialAnswer = '';

      for (const part of parts) {
        if (part.text) {
          initialAnswer += part.text;
        }

        // Process function calls
        if (part.functionCall) {
          const fnName = part.functionCall.name;
          const fnArgs = part.functionCall.args || {};
          console.log(`[GeminiService] executing tool: ${fnName}`, fnArgs);

          try {
            const toolResult = await ToolExecutor.execute(fnName, fnArgs, execCtx);
            toolCallsExecuted.push(toolResult);

            if (!initialAnswer) {
              if (fnName === 'add_expense') {
                initialAnswer = `Done bhai! Recorded **${currencySymbol}${fnArgs.amount}** for **"${fnArgs.title}"** under **${fnArgs.category}** 🛒✨`;
              } else if (fnName === 'add_income') {
                initialAnswer = `Done bhai! Recorded **${currencySymbol}${fnArgs.amount}** for **"${fnArgs.title}"** (${fnArgs.source || 'Income'}) 💰✨`;
              } else if (fnName === 'add_shopping_item') {
                initialAnswer = `Added **"${fnArgs.name}"** to your household grocery checklist! 📝`;
              } else if (fnName === 'create_task') {
                initialAnswer = `Scheduled task **"${fnArgs.title}"** for you! ⏰`;
              } else if (fnName === 'save_memory') {
                initialAnswer = `Got it bhai! Maine yeh hamesha ke liye yaad rakh liya: **"${fnArgs.content}"** 🧠✨ Ab se main iska dhyan rakhunga!`;
              } else if (toolResult.message) {
                initialAnswer = toolResult.message;
              }
            }
          } catch (toolErr) {
            console.error(`[GeminiService] tool execution failed for ${fnName}:`, toolErr);
          }
        }
      }

      if (toolCallsExecuted.some((t) => t.success)) {
        await invalidateHouseholdDashboard(householdId).catch(() => {});
      }

      return {
        answer: initialAnswer || "Haanji! Main ready hoon. Aap mujhse ghar ke kharche, budgeting tips, domestic planning ya koi bhi sawal pooch sakte hain!",
        toolCallsExecuted,
        modelUsed: usedModel,
        suggestions: [
          'Show my spending this month',
          'Show upcoming bills',
          'What is on my shopping list?',
        ],
      };
    } catch (err) {
      console.error('[GeminiService] Unexpected error:', err);
      return null;
    }
  }
}
