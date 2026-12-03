import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import QRCode from 'qrcode';
import { WebSocketServer, WebSocket } from 'ws';
import { Modality, type LiveServerMessage } from '@google/genai';
import { createServer as createViteServer } from 'vite';

import { db, dbPath, logSystemError, newId, recordAiUsage } from './server/db/index.ts';
import {
  clearAuthCookie,
  comparePassword,
  getUserById,
  hashPassword,
  requireAdmin,
  requireAuth,
  setAuthCookie,
  signAuthToken,
  verifyAuthToken,
  type AuthenticatedRequest,
} from './server/lib/auth.ts';
import {
  buildLiveVoiceSystemInstruction,
  detectChatImageIntent,
  enhanceImagePrompt,
  exploreMapsPlaces,
  formatProviderError,
  generateEmbedding,
  generateLyriaMusic,
  generateOmniVideo,
  generateStructuredText,
  generateStudioVisual,
  getAvailableModels,
  getGeminiBetaClient,
  getGeminiClient,
  getProviderStatuses,
  streamUnifiedChat,
  synthesizeSpeechWav,
  transcribeAudioBuffer,
} from './server/lib/ai/providers.ts';
import { verifyFirebaseIdToken } from './src/lib/firebase-admin.ts';
import {
  deleteSqlMapBookmark,
  findSqlUserByEmail,
  getOrCreateSqlUser,
  listSqlGameScores,
  listSqlMapBookmarks,
  listSqlMediaCreations,
  recordSqlMediaCreation,
  saveSqlGameScore,
  saveSqlMapBookmark,
  updateSqlUserPassword,
} from './src/db/users.ts';
import { extractDocumentText, indexDocumentChunks, retrieveRelevantChunks } from './server/lib/ai/rag.ts';
import { maybeExtractMemory, retrieveRelevantMemories } from './server/lib/ai/memory.ts';
import { AI_TOOLS_CATALOG } from './server/lib/tools/catalog.ts';
import {
  GENERATION_FEATURES,
  UsageControlError,
  finalizeGenerationSuccess,
  getUsageControlSettings,
  getUserFeatureQuotas,
  isValidFeatureId,
  refundGenerationReservation,
  reserveGenerationSlot,
  saveUsageControlSettings,
  type FeatureId,
  type GenerationReservation,
  type UsageControlSettings,
} from './server/lib/usageControl.ts';
import type {
  AdCreditPack,
  AttachmentPayload,
  LanguagePreference,
  PaymentMethodId,
  PaymentMethodInfo,
  PaymentOrder,
  PlanDefinition,
  PlanTier,
  ThinkingMode,
  UserPreferences,
  UserRole,
} from './src/types/nexora.ts';

const isProd = process.env.NODE_ENV === 'production';
const portArgIdx = process.argv.indexOf('--port');
const cliPort = portArgIdx !== -1 ? Number(process.argv[portArgIdx + 1]) : NaN;
const envPort = Number(process.env.PORT);
const PORT =
  Number.isFinite(cliPort) && cliPort > 0
    ? cliPort
    : Number.isFinite(envPort) && envPort > 0 && (isProd || envPort !== 8080)
    ? envPort
    : 3000;

const MERCHANT_UPI_VPA = (process.env.MERCHANT_UPI_ID || 'nexoraai@oksbi').trim();
const MERCHANT_NAME = (process.env.MERCHANT_NAME || 'Nexora AI').trim();

const PLANS: PlanDefinition[] = [
  {
    id: 'free',
    name: 'Free',
    tagline: '1st Plan · Essential AI access at zero cost',
    priceMonthlyInr: 0,
    priceMonthlyUsd: 0,
    dailyMessageLimit: 50,
    monthlyImageLimit: 15,
    maxDocumentMb: 10,
    adCreditsIncluded: 0,
    modelsAllowed: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gpt-4o-mini', 'claude-3-5-haiku-latest'],
    features: [
      '50 AI chat turns per day',
      'Live Voice Call & Microphone Talk',
      '15 Studio visuals per month',
      '10 MB document uploads with RAG Q&A',
      'Live Google Search web citations',
      'All languages learning & expressive replies',
    ],
  },
  {
    id: 'starter',
    name: 'Ad Credits',
    tagline: '2nd Plan · Extra Ad Credits & boosted limits',
    priceMonthlyInr: 199,
    priceMonthlyUsd: 3,
    dailyMessageLimit: 150,
    monthlyImageLimit: 50,
    maxDocumentMb: 15,
    adCreditsIncluded: 500,
    modelsAllowed: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gpt-4o-mini', 'claude-3-5-haiku-latest'],
    features: [
      '500 Ad Credits included every cycle',
      '150 AI chat turns per day (+ Ad Credits overflow)',
      '50 Studio visuals per month',
      '15 MB document RAG & memory sync',
      'Earn +25 free Ad Credits via daily sponsored claims',
      'All voice profiles & 15 AI workflow tools',
    ],
  },
  {
    id: 'pro',
    name: 'Pro',
    tagline: '3rd Plan · For builders, coders, and creators',
    priceMonthlyInr: 799,
    priceMonthlyUsd: 10,
    dailyMessageLimit: 500,
    monthlyImageLimit: 200,
    maxDocumentMb: 25,
    adCreditsIncluded: 1500,
    modelsAllowed: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gpt-4o', 'gpt-4o-mini', 'claude-3-5-sonnet-latest', 'claude-3-5-haiku-latest'],
    features: [
      '1,500 Ad Credits included',
      '500 AI chat turns per day',
      '200 Studio visuals per month',
      '25 MB multi-document RAG synthesis',
      'Priority multi-provider model routing',
      'Full Coding Workspace & HTML/CSS/JS preview',
    ],
  },
  {
    id: 'premium',
    name: 'Premium',
    tagline: '4th Plan · High-throughput research & deep reasoning',
    priceMonthlyInr: 1999,
    priceMonthlyUsd: 24,
    dailyMessageLimit: 2000,
    monthlyImageLimit: 800,
    maxDocumentMb: 50,
    adCreditsIncluded: 5000,
    modelsAllowed: ['all'],
    features: [
      '5,000 Ad Credits included',
      '2,000 AI chat turns per day',
      '800 Studio visuals per month',
      '50 MB high-volume RAG document indexing',
      'All configured flagship models + Deep Thinking',
      'Priority Live Voice & fast queue handling',
    ],
  },
  {
    id: 'ultra',
    name: 'Ultra',
    tagline: '5th Plan · Maximum capacity for teams & power users',
    priceMonthlyInr: 3999,
    priceMonthlyUsd: 49,
    dailyMessageLimit: 5000,
    monthlyImageLimit: 2000,
    maxDocumentMb: 100,
    adCreditsIncluded: 15000,
    modelsAllowed: ['all'],
    features: [
      '15,000 Ad Credits included',
      '5,000 AI chat turns per day',
      '2,000 Studio visuals per month',
      '100 MB enterprise document & codebase RAG',
      'Unlimited model switching across all providers',
      'Priority support & administrative audit telemetry',
    ],
  },
];

const AD_CREDIT_PACKS: AdCreditPack[] = [
  { id: 'pack-250', name: 'Starter Boost', credits: 250, priceInr: 49 },
  { id: 'pack-750', name: 'Creator Pack', credits: 750, priceInr: 129, bonusLabel: '+15% Value' },
  { id: 'pack-2000', name: 'Power Vault', credits: 2000, priceInr: 299, bonusLabel: 'Best Value' },
];

const PAYMENT_METHODS: PaymentMethodInfo[] = [
  {
    id: 'fampay',
    name: 'FamPay',
    category: 'upi',
    subtitle: 'Pay via FamPay UPI ID (@fam) or scan QR inside FamApp',
    handles: ['@fam'],
    merchantVpa: MERCHANT_UPI_VPA,
  },
  {
    id: 'phonepe',
    name: 'PhonePe',
    category: 'upi',
    subtitle: 'Instant PhonePe UPI (@ybl / @ibl / @axl) & QR intent',
    handles: ['@ybl', '@ibl', '@axl'],
    merchantVpa: MERCHANT_UPI_VPA,
  },
  {
    id: 'sbi',
    name: 'SBI Pay / NetBanking',
    category: 'bank',
    subtitle: 'State Bank of India YONO UPI (@oksbi) or SBI NetBanking transfer',
    handles: ['@oksbi', '@sbi'],
    merchantVpa: MERCHANT_UPI_VPA,
  },
  {
    id: 'upi',
    name: 'Google Pay / Any UPI',
    category: 'upi',
    subtitle: 'BHIM, Google Pay (@okaxis / @okicici), Paytm & all UPI apps',
    handles: ['@okicici', '@okaxis', '@okhdfcbank', '@paytm'],
    merchantVpa: MERCHANT_UPI_VPA,
  },
  {
    id: 'card',
    name: 'Debit / Credit Card',
    category: 'card',
    subtitle: 'Visa, Mastercard, RuPay Debit & Credit Cards',
    handles: [],
    merchantVpa: MERCHANT_UPI_VPA,
  },
];

function getPlatformSettings(): Record<string, unknown> {
  const row = db.prepare('SELECT value_json FROM system_settings WHERE key = ?').get('platform') as
    | { value_json: string }
    | undefined;
  if (!row) return {};
  try {
    return JSON.parse(row.value_json);
  } catch {
    return {};
  }
}

function sendUsageControlError(res: express.Response, err: unknown) {
  if (err instanceof UsageControlError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      details: err.details,
    });
    return true;
  }
  return false;
}

function getUserPreferences(userId: string): UserPreferences {
  const row = db
    .prepare(
      'SELECT theme, default_model, language, memory_enabled, thinking_mode, voice_name FROM user_preferences WHERE user_id = ?'
    )
    .get(userId) as
    | {
        theme: 'dark' | 'light';
        default_model: string;
        language: LanguagePreference;
        memory_enabled: number;
        thinking_mode: ThinkingMode;
        voice_name: string;
      }
    | undefined;

  if (!row) {
    db.prepare('INSERT OR IGNORE INTO user_preferences (user_id, default_model, thinking_mode) VALUES (?, ?, ?)').run(
      userId,
      'gemini-3.1-flash-lite',
      'low'
    );
    return {
      theme: 'dark',
      defaultModel: 'gemini-3.1-flash-lite',
      language: 'en',
      memoryEnabled: true,
      thinkingMode: 'low',
      voiceName: 'Kore',
    };
  }
  return {
    theme: row.theme,
    defaultModel: row.default_model,
    language: row.language,
    memoryEnabled: Boolean(row.memory_enabled),
    thinkingMode: row.thinking_mode,
    voiceName: row.voice_name,
  };
}

function getPlanLimits(plan: PlanTier) {
  const settings = getPlatformSettings();
  if (plan === 'ultra') {
    return {
      dailyMessages: Number(settings.ultraDailyMessages) || 5000,
      monthlyImages: Number(settings.ultraMonthlyImages) || 2000,
    };
  }
  if (plan === 'premium') {
    return {
      dailyMessages: Number(settings.premiumDailyMessages) || 2000,
      monthlyImages: Number(settings.premiumMonthlyImages) || 800,
    };
  }
  if (plan === 'pro') {
    return {
      dailyMessages: Number(settings.proDailyMessages) || 500,
      monthlyImages: Number(settings.proMonthlyImages) || 200,
    };
  }
  if (plan === 'starter') {
    return {
      dailyMessages: Number(settings.starterDailyMessages) || 150,
      monthlyImages: Number(settings.starterMonthlyImages) || 50,
    };
  }
  return {
    dailyMessages: Number(settings.freeDailyMessages) || 50,
    monthlyImages: Number(settings.freeMonthlyImages) || 15,
  };
}

function getDailyMessageUsage(userId: string): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) as count FROM ai_usage WHERE user_id = ? AND endpoint = 'chat' AND date(created_at) = date('now')"
    )
    .get(userId) as { count: number };
  return row?.count ?? 0;
}

function getMonthlyImageUsage(userId: string): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) as count FROM generated_images WHERE user_id = ? AND strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')"
    )
    .get(userId) as { count: number };
  return row?.count ?? 0;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      frameguard: false,
    })
  );
  app.use(cookieParser());
  app.use(express.json({ limit: '16mb' }));
  app.use(express.urlencoded({ extended: true, limit: '16mb' }));

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 180,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down briefly.' },
  });
  app.use('/api', apiLimiter);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 },
  });

  // ==========================================
  // PUBLIC HEALTH, MODELS, PLANS
  // ==========================================
  app.get('/api/health', (_req, res) => {
    const models = getAvailableModels();
    res.json({
      status: 'ok',
      service: 'Nexora AI',
      configuredModelsCount: models.length,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/models', (_req, res) => {
    res.json({
      models: getAvailableModels(),
      providers: getProviderStatuses().map((p) => ({
        id: p.id,
        name: p.name,
        configured: p.configured,
        models: p.models,
      })),
    });
  });

  function getDailyAdClaimsCount(userId: string): number {
    const row = db
      .prepare("SELECT COUNT(*) as count FROM ad_credit_claims WHERE user_id = ? AND date(created_at) = date('now')")
      .get(userId) as { count: number };
    return row?.count ?? 0;
  }

  function mapOrderRow(row: {
    id: string;
    order_ref: string;
    user_id: string;
    item_type: 'plan' | 'credits';
    plan_id: PlanTier | null;
    pack_id: string | null;
    credits_amount: number;
    amount_inr: number;
    payment_method: PaymentMethodId;
    payer_handle: string | null;
    upi_uri: string | null;
    utr_reference: string | null;
    status: 'pending' | 'completed' | 'cancelled';
    created_at: string;
    verified_at: string | null;
  }): PaymentOrder {
    return {
      id: row.id,
      orderRef: row.order_ref,
      userId: row.user_id,
      itemType: row.item_type,
      planId: row.plan_id,
      packId: row.pack_id,
      creditsAmount: row.credits_amount,
      amountInr: row.amount_inr,
      paymentMethod: row.payment_method,
      payerHandle: row.payer_handle,
      upiUri: row.upi_uri,
      utrReference: row.utr_reference,
      status: row.status,
      createdAt: row.created_at,
      verifiedAt: row.verified_at,
    };
  }

  app.get('/api/subscriptions/plans', (req, res) => {
    const authHeader = req.headers.authorization;
    const cookies = (req as express.Request & { cookies?: Record<string, string> }).cookies;
    const cookieToken = cookies?.nexora_session || cookies?.nova_session;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : cookieToken;
    const decoded = token ? verifyAuthToken(token) : null;
    const claimsRemainingToday = decoded ? Math.max(0, 3 - getDailyAdClaimsCount(decoded.sub)) : 3;

    res.json({
      plans: PLANS,
      creditPacks: AD_CREDIT_PACKS,
      paymentMethods: PAYMENT_METHODS,
      claimsRemainingToday,
      gateways: {
        razorpayConfigured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
        stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY),
        upiDirectConfigured: true,
        merchantVpa: MERCHANT_UPI_VPA,
      },
    });
  });

  app.post('/api/credits/claim-ad', requireAuth, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const claimsToday = getDailyAdClaimsCount(userId);
    if (claimsToday >= 3) {
      return res.status(429).json({
        error: 'Daily free Ad Credits limit reached (3/3 today). Top up anytime or return tomorrow.',
        claimsRemainingToday: 0,
      });
    }
    const reward = 25;
    const claimId = newId();
    db.prepare('INSERT INTO ad_credit_claims (id, user_id, credits) VALUES (?, ?, ?)').run(claimId, userId, reward);
    db.prepare("UPDATE users SET ad_credits = ad_credits + ?, updated_at = datetime('now') WHERE id = ?").run(reward, userId);
    db.prepare(
      `INSERT OR IGNORE INTO ai_credit_transactions (id, user_id, request_id, feature_id, transaction_type, credits, status, note)
       VALUES (?, ?, ?, 'ad_claim', 'claim', ?, 'completed', 'Daily sponsored Ad Credits claim')`
    ).run(newId(), userId, `claim:${claimId}`, reward);
    const updatedUser = getUserById(userId)!;
    res.json({
      awarded: reward,
      adCredits: updatedUser.adCredits,
      claimsRemainingToday: Math.max(0, 2 - claimsToday),
      user: updatedUser,
      quotas: getUserFeatureQuotas(userId, updatedUser.plan),
    });
  });

  app.get('/api/payments/orders', requireAuth, (req: AuthenticatedRequest, res) => {
    const rows = db
      .prepare('SELECT * FROM payment_orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 30')
      .all(req.user!.id) as Array<{
      id: string;
      order_ref: string;
      user_id: string;
      item_type: 'plan' | 'credits';
      plan_id: PlanTier | null;
      pack_id: string | null;
      credits_amount: number;
      amount_inr: number;
      payment_method: PaymentMethodId;
      payer_handle: string | null;
      upi_uri: string | null;
      utr_reference: string | null;
      status: 'pending' | 'completed' | 'cancelled';
      created_at: string;
      verified_at: string | null;
    }>;
    res.json({ orders: rows.map(mapOrderRow) });
  });

  app.post('/api/payments/orders', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { itemType, planId, packId, paymentMethod, payerHandle } = req.body as {
        itemType?: 'plan' | 'credits';
        planId?: PlanTier;
        packId?: string;
        paymentMethod?: PaymentMethodId;
        payerHandle?: string;
      };

      const validMethods: PaymentMethodId[] = ['fampay', 'phonepe', 'sbi', 'upi', 'card'];
      if (!paymentMethod || !validMethods.includes(paymentMethod)) {
        return res.status(400).json({ error: 'Select a valid payment method (FamPay, PhonePe, SBI, UPI, or Card).' });
      }

      let amountInr = 0;
      let creditsAmount = 0;
      let resolvedPlanId: PlanTier | null = null;
      let resolvedPackId: string | null = null;
      let note = 'Nexora AI';

      if (itemType === 'credits') {
        const pack = AD_CREDIT_PACKS.find((p) => p.id === packId);
        if (!pack) {
          return res.status(400).json({ error: 'Selected Ad Credits pack does not exist.' });
        }
        amountInr = pack.priceInr;
        creditsAmount = pack.credits;
        resolvedPackId = pack.id;
        note = `Nexora ${pack.credits} Ad Credits`;
      } else {
        const plan = PLANS.find((p) => p.id === planId);
        if (!plan) {
          return res.status(400).json({ error: 'Selected plan does not exist.' });
        }
        if (plan.id === 'free' || plan.priceMonthlyInr <= 0) {
          // Switching back to free tier requires no payment
          db.prepare("UPDATE users SET plan = 'free', updated_at = datetime('now') WHERE id = ?").run(req.user!.id);
          const updatedUser = getUserById(req.user!.id)!;
          return res.json({ immediateSwitch: true, user: updatedUser });
        }
        amountInr = plan.priceMonthlyInr;
        creditsAmount = plan.adCreditsIncluded;
        resolvedPlanId = plan.id;
        note = `Nexora ${plan.name} Plan`;
      }

      const trimmedHandle = (payerHandle || '').trim();
      if (paymentMethod !== 'card' && trimmedHandle && !/^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/.test(trimmedHandle) && !/^\d{6,18}$/.test(trimmedHandle)) {
        return res.status(400).json({ error: 'Enter a valid UPI ID (e.g. name@fam, name@ybl, name@oksbi) or SBI Account/Phone number.' });
      }

      const id = newId();
      const orderRef = `NXR${Date.now().toString().slice(-6)}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      let upiUri: string | null = null;
      let qrDataUrl: string | null = null;

      if (paymentMethod !== 'card') {
        const params = new URLSearchParams({
          pa: MERCHANT_UPI_VPA,
          pn: MERCHANT_NAME,
          tr: orderRef,
          tn: note,
          am: String(amountInr),
          cu: 'INR',
        });
        upiUri = `upi://pay?${params.toString()}`;
        qrDataUrl = await QRCode.toDataURL(upiUri, {
          width: 240,
          margin: 1,
          color: { dark: '#09090B', light: '#FFFFFF' },
        });
      }

      db.prepare(
        `INSERT INTO payment_orders (
          id, user_id, order_ref, item_type, plan_id, pack_id, credits_amount, amount_inr,
          payment_method, payer_handle, upi_uri, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
      ).run(
        id,
        req.user!.id,
        orderRef,
        itemType === 'credits' ? 'credits' : 'plan',
        resolvedPlanId,
        resolvedPackId,
        creditsAmount,
        amountInr,
        paymentMethod,
        trimmedHandle || null,
        upiUri
      );

      const row = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(id) as {
        id: string;
        order_ref: string;
        user_id: string;
        item_type: 'plan' | 'credits';
        plan_id: PlanTier | null;
        pack_id: string | null;
        credits_amount: number;
        amount_inr: number;
        payment_method: PaymentMethodId;
        payer_handle: string | null;
        upi_uri: string | null;
        utr_reference: string | null;
        status: 'pending' | 'completed' | 'cancelled';
        created_at: string;
        verified_at: string | null;
      };

      res.status(201).json({
        order: { ...mapOrderRow(row), qrDataUrl },
        merchantVpa: MERCHANT_UPI_VPA,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create payment order';
      logSystemError('/api/payments/orders', msg, req.user?.id);
      res.status(500).json({ error: 'Unable to initialize payment order.' });
    }
  });

  app.post('/api/payments/orders/:id/verify', requireAuth, (req: AuthenticatedRequest, res) => {
    const { utrReference } = req.body as { utrReference?: string };
    const cleanUtr = (utrReference || '').trim().toUpperCase();

    if (!cleanUtr || cleanUtr.length < 6 || !/^[A-Z0-9_-]{6,40}$/.test(cleanUtr)) {
      return res.status(400).json({
        error: 'Enter a valid 6–40 character UTR / Bank Transaction Reference from FamPay, PhonePe, SBI, or your card receipt.',
      });
    }

    const order = db
      .prepare('SELECT * FROM payment_orders WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user!.id) as
      | {
          id: string;
          order_ref: string;
          user_id: string;
          item_type: 'plan' | 'credits';
          plan_id: PlanTier | null;
          pack_id: string | null;
          credits_amount: number;
          amount_inr: number;
          payment_method: PaymentMethodId;
          payer_handle: string | null;
          upi_uri: string | null;
          utr_reference: string | null;
          status: 'pending' | 'completed' | 'cancelled';
          created_at: string;
          verified_at: string | null;
        }
      | undefined;

    if (!order) {
      return res.status(404).json({ error: 'Payment order not found.' });
    }
    if (order.status === 'completed') {
      return res.json({ order: mapOrderRow(order), user: getUserById(req.user!.id)! });
    }
    if (order.status === 'cancelled') {
      return res.status(400).json({ error: 'Cancelled orders cannot be verified. Create a new order.' });
    }

    const duplicateUtr = db
      .prepare("SELECT id FROM payment_orders WHERE utr_reference = ? AND status = 'completed' AND id != ?")
      .get(cleanUtr, order.id);
    if (duplicateUtr) {
      return res.status(409).json({ error: 'This UTR / Transaction Reference has already been redeemed.' });
    }

    db.exec('BEGIN;');
    try {
      db.prepare(
        "UPDATE payment_orders SET utr_reference = ?, status = 'completed', verified_at = datetime('now') WHERE id = ?"
      ).run(cleanUtr, order.id);

      if (order.item_type === 'plan' && order.plan_id) {
        db.prepare(
          "UPDATE users SET plan = ?, ad_credits = ad_credits + ?, updated_at = datetime('now') WHERE id = ?"
        ).run(order.plan_id, order.credits_amount, req.user!.id);
      } else if (order.credits_amount > 0) {
        db.prepare(
          "UPDATE users SET ad_credits = ad_credits + ?, updated_at = datetime('now') WHERE id = ?"
        ).run(order.credits_amount, req.user!.id);
      }
      if (order.credits_amount > 0) {
        db.prepare(
          `INSERT OR IGNORE INTO ai_credit_transactions (id, user_id, request_id, feature_id, transaction_type, credits, status, note)
           VALUES (?, ?, ?, 'billing', 'purchase', ?, 'completed', ?)`
        ).run(
          newId(),
          req.user!.id,
          `order:${order.id}`,
          order.credits_amount,
          `${order.item_type === 'plan' ? `Plan ${order.plan_id}` : 'Ad Credits Pack'} (${order.order_ref})`
        );
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      const msg = err instanceof Error ? err.message : 'Verification failed';
      logSystemError('/api/payments/orders/verify', msg, req.user!.id);
      return res.status(500).json({ error: 'Unable to complete payment verification.' });
    }

    const updatedOrder = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(order.id) as typeof order;
    const updatedUser = getUserById(req.user!.id)!;
    res.json({
      order: mapOrderRow(updatedOrder),
      user: updatedUser,
      quotas: getUserFeatureQuotas(req.user!.id, updatedUser.plan),
    });
  });

  app.post('/api/payments/orders/:id/cancel', requireAuth, (req: AuthenticatedRequest, res) => {
    const order = db
      .prepare('SELECT id, status FROM payment_orders WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user!.id) as { id: string; status: string } | undefined;
    if (!order) return res.status(404).json({ error: 'Payment order not found.' });
    if (order.status !== 'pending') {
      return res.status(400).json({ error: 'Only pending orders can be cancelled.' });
    }
    db.prepare("UPDATE payment_orders SET status = 'cancelled' WHERE id = ?").run(order.id);
    res.json({ success: true });
  });

  // ==========================================
  // AUTHENTICATION & ACCOUNT ROUTES
  // ==========================================
  async function hydrateUserFromCloudSql(normalizedEmail: string): Promise<{
    id: string;
    email: string;
    password_hash: string;
    has_password: number;
    role: UserRole;
  } | null> {
    const sqlUser = await findSqlUserByEmail(normalizedEmail);
    if (!sqlUser) return null;

    const existing = db
      .prepare('SELECT id, email, password_hash, has_password, role FROM users WHERE email = ?')
      .get(normalizedEmail) as
      | { id: string; email: string; password_hash: string; has_password: number; role: UserRole }
      | undefined;

    if (existing) {
      if (!existing.has_password && sqlUser.hasPassword && sqlUser.passwordHash) {
        db.prepare(
          "UPDATE users SET password_hash = ?, has_password = 1, updated_at = datetime('now') WHERE id = ?"
        ).run(sqlUser.passwordHash, existing.id);
        return {
          ...existing,
          password_hash: sqlUser.passwordHash,
          has_password: 1,
        };
      }
      return existing;
    }

    const userCountRow = db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number };
    const adminEmail = (process.env.ADMIN_EMAIL || 'savohere1@gmail.com').trim().toLowerCase();
    const role: UserRole =
      sqlUser.role === 'admin' || userCountRow.c === 0 || normalizedEmail === adminEmail ? 'admin' : 'user';
    const validPlans: PlanTier[] = ['free', 'starter', 'pro', 'premium', 'ultra'];
    const plan: PlanTier = validPlans.includes(sqlUser.plan as PlanTier) ? (sqlUser.plan as PlanTier) : 'free';

    const id = sqlUser.externalId || newId();
    const hasPassword = Boolean(sqlUser.hasPassword && sqlUser.passwordHash);
    const passwordHash =
      sqlUser.passwordHash || (await hashPassword(crypto.randomBytes(24).toString('hex')));

    db.prepare(
      `INSERT OR IGNORE INTO users (id, email, name, password_hash, has_password, role, plan, ad_credits, avatar_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      normalizedEmail,
      sqlUser.name || normalizedEmail.split('@')[0] || 'Nexora User',
      passwordHash,
      hasPassword ? 1 : 0,
      role,
      plan,
      sqlUser.adCredits ?? 0,
      sqlUser.avatarUrl ?? null
    );
    db.prepare('INSERT OR IGNORE INTO user_preferences (user_id, default_model, thinking_mode) VALUES (?, ?, ?)').run(
      id,
      'gemini-3.1-flash-lite',
      'low'
    );

    const hydrated = db
      .prepare('SELECT id, email, password_hash, has_password, role FROM users WHERE email = ?')
      .get(normalizedEmail) as
      | { id: string; email: string; password_hash: string; has_password: number; role: UserRole }
      | undefined;
    return hydrated || null;
  }

  app.post('/api/auth/register', async (req, res) => {
    try {
      const settings = getPlatformSettings();
      if (settings.allowRegistrations === false) {
        return res.status(403).json({ error: 'New registrations are currently paused by the administrator.' });
      }
      const { email, password, name, rememberMe = true } = req.body as {
        email?: string;
        password?: string;
        name?: string;
        rememberMe?: boolean;
      };
      const normalizedEmail = (email || '').trim().toLowerCase();
      const trimmedName = (name || '').trim();

      if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      if (!trimmedName || trimmedName.length < 2) {
        return res.status(400).json({ error: 'Name must be at least 2 characters.' });
      }
      if (!password || password.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      }

      let existing = db
        .prepare('SELECT id, has_password FROM users WHERE email = ?')
        .get(normalizedEmail) as { id: string; has_password?: number } | undefined;
      if (!existing) {
        const hydrated = await hydrateUserFromCloudSql(normalizedEmail);
        if (hydrated) {
          existing = { id: hydrated.id, has_password: hydrated.has_password };
        }
      }
      if (existing) {
        if (existing.has_password === 0) {
          return res.status(409).json({
            error: 'An account with this email already exists via Google Sign-In. Sign in with Google or set a password below.',
            code: 'PASSWORD_NOT_SET',
            email: normalizedEmail,
          });
        }
        return res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
      }

      const userCountRow = db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number };
      const adminEmail = (process.env.ADMIN_EMAIL || 'savohere1@gmail.com').trim().toLowerCase();
      const role: UserRole = userCountRow.c === 0 || normalizedEmail === adminEmail ? 'admin' : 'user';

      const id = newId();
      const passwordHash = await hashPassword(password);
      db.prepare(
        'INSERT INTO users (id, email, name, password_hash, has_password, role, plan) VALUES (?, ?, ?, ?, 1, ?, ?)'
      ).run(id, normalizedEmail, trimmedName, passwordHash, role, 'free');
      db.prepare('INSERT INTO user_preferences (user_id, default_model, thinking_mode) VALUES (?, ?, ?)').run(
        id,
        'gemini-3.1-flash-lite',
        'low'
      );

      const user = getUserById(id)!;
      const preferences = getUserPreferences(id);
      const token = signAuthToken({ id: user.id, email: user.email, role: user.role }, rememberMe !== false);
      setAuthCookie(res, token, rememberMe !== false, req);
      await getOrCreateSqlUser({
        externalId: user.id,
        email: user.email,
        name: user.name,
        passwordHash,
        hasPassword: true,
        role: user.role,
        plan: user.plan,
        adCredits: user.adCredits,
      });

      res.status(201).json({ user, preferences, token });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Registration failed';
      logSystemError('/api/auth/register', msg);
      res.status(500).json({ error: 'Unable to complete registration.' });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const { email, password, rememberMe = true } = req.body as {
        email?: string;
        password?: string;
        rememberMe?: boolean;
      };
      const normalizedEmail = (email || '').trim().toLowerCase();
      if (!normalizedEmail || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
      }

      let row = db
        .prepare('SELECT id, email, password_hash, has_password, role FROM users WHERE email = ?')
        .get(normalizedEmail) as
        | { id: string; email: string; password_hash: string; has_password?: number; role: UserRole }
        | undefined;

      if (!row) {
        const hydrated = await hydrateUserFromCloudSql(normalizedEmail);
        if (hydrated) {
          row = hydrated;
        }
      }

      if (!row) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      const passwordMatches = await comparePassword(password, row.password_hash);
      if (!passwordMatches) {
        if (row.has_password === 0) {
          return res.status(409).json({
            error:
              'This account was created with Google Sign-In and does not have a password yet. Continue with Google or set a password below.',
            code: 'PASSWORD_NOT_SET',
            email: row.email,
          });
        }
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      if (row.has_password === 0) {
        db.prepare('UPDATE users SET has_password = 1 WHERE id = ?').run(row.id);
      }

      const user = getUserById(row.id)!;
      const preferences = getUserPreferences(row.id);
      const token = signAuthToken({ id: user.id, email: user.email, role: user.role }, rememberMe !== false);
      setAuthCookie(res, token, rememberMe !== false, req);
      await getOrCreateSqlUser({
        externalId: user.id,
        email: user.email,
        name: user.name,
        passwordHash: row.password_hash,
        hasPassword: true,
        role: user.role,
        plan: user.plan,
        adCredits: user.adCredits,
        avatarUrl: user.avatarUrl ?? null,
      });

      res.json({ user, preferences, token });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Login failed';
      logSystemError('/api/auth/login', msg);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  app.post('/api/auth/link-password', async (req, res) => {
    try {
      const { idToken, newPassword, rememberMe = true } = req.body as {
        idToken?: string;
        newPassword?: string;
        rememberMe?: boolean;
      };
      if (!idToken) {
        return res.status(400).json({ error: 'Google verification token is required to link a password.' });
      }
      if (!newPassword || newPassword.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      }

      const decoded = await verifyFirebaseIdToken(idToken);
      const normalizedEmail = (decoded.email || '').trim().toLowerCase();
      if (!normalizedEmail) {
        return res.status(400).json({ error: 'Google account must provide a valid email address.' });
      }

      let existing = db
        .prepare('SELECT id, has_password FROM users WHERE email = ?')
        .get(normalizedEmail) as { id: string; has_password?: number } | undefined;

      if (!existing) {
        const hydrated = await hydrateUserFromCloudSql(normalizedEmail);
        if (hydrated) {
          existing = { id: hydrated.id, has_password: hydrated.has_password };
        }
      }

      const passwordHash = await hashPassword(newPassword);
      const displayName =
        (decoded.name || normalizedEmail.split('@')[0] || 'Nexora User').trim().slice(0, 80);
      const avatarUrl = typeof decoded.picture === 'string' ? decoded.picture : null;

      if (!existing) {
        const userCountRow = db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number };
        const adminEmail = (process.env.ADMIN_EMAIL || 'savohere1@gmail.com').trim().toLowerCase();
        const role: UserRole = userCountRow.c === 0 || normalizedEmail === adminEmail ? 'admin' : 'user';
        const id = newId();
        db.prepare(
          'INSERT INTO users (id, email, name, password_hash, has_password, role, plan, avatar_url) VALUES (?, ?, ?, ?, 1, ?, ?, ?)'
        ).run(id, normalizedEmail, displayName, passwordHash, role, 'free', avatarUrl);
        db.prepare('INSERT INTO user_preferences (user_id, default_model, thinking_mode) VALUES (?, ?, ?)').run(
          id,
          'gemini-3.1-flash-lite',
          'low'
        );
        existing = { id, has_password: 1 };
      } else {
        db.prepare(
          "UPDATE users SET password_hash = ?, has_password = 1, avatar_url = COALESCE(avatar_url, ?), updated_at = datetime('now') WHERE id = ?"
        ).run(passwordHash, avatarUrl, existing.id);
      }

      const user = getUserById(existing.id)!;
      const preferences = getUserPreferences(existing.id);
      const token = signAuthToken({ id: user.id, email: user.email, role: user.role }, rememberMe !== false);
      setAuthCookie(res, token, rememberMe !== false, req);
      await getOrCreateSqlUser({
        externalId: decoded.uid || user.id,
        email: user.email,
        name: user.name,
        passwordHash,
        hasPassword: true,
        role: user.role,
        plan: user.plan,
        adCredits: user.adCredits,
        avatarUrl: user.avatarUrl ?? null,
      });

      res.json({ user, preferences, token });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to verify Google account';
      logSystemError('/api/auth/link-password', msg);
      res.status(401).json({ error: 'Unable to verify Google account to link password.' });
    }
  });

  app.post('/api/auth/firebase', async (req, res) => {
    try {
      const { idToken, rememberMe = true } = req.body as { idToken?: string; rememberMe?: boolean };
      if (!idToken) {
        return res.status(400).json({ error: 'Firebase ID token is required.' });
      }

      const decoded = await verifyFirebaseIdToken(idToken);
      const normalizedEmail = (decoded.email || '').trim().toLowerCase();
      if (!normalizedEmail) {
        return res.status(400).json({ error: 'Google account must provide a valid email address.' });
      }

      const displayName =
        (decoded.name || normalizedEmail.split('@')[0] || 'Nexora User').trim().slice(0, 80);
      const avatarUrl = typeof decoded.picture === 'string' ? decoded.picture : null;

      let existing = db
        .prepare('SELECT id, has_password FROM users WHERE email = ?')
        .get(normalizedEmail) as { id: string; has_password?: number } | undefined;

      if (!existing) {
        const hydrated = await hydrateUserFromCloudSql(normalizedEmail);
        if (hydrated) {
          existing = { id: hydrated.id, has_password: hydrated.has_password };
        }
      }

      if (!existing) {
        const settings = getPlatformSettings();
        if (settings.allowRegistrations === false) {
          return res.status(403).json({ error: 'New registrations are currently paused.' });
        }
        const userCountRow = db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number };
        const adminEmail = (process.env.ADMIN_EMAIL || 'savohere1@gmail.com').trim().toLowerCase();
        const role: UserRole = userCountRow.c === 0 || normalizedEmail === adminEmail ? 'admin' : 'user';
        const id = newId();
        const randomHash = await hashPassword(crypto.randomBytes(24).toString('hex'));

        db.prepare(
          'INSERT INTO users (id, email, name, password_hash, has_password, role, plan, avatar_url) VALUES (?, ?, ?, ?, 0, ?, ?, ?)'
        ).run(id, normalizedEmail, displayName, randomHash, role, 'free', avatarUrl);

        db.prepare('INSERT INTO user_preferences (user_id, default_model, thinking_mode) VALUES (?, ?, ?)').run(
          id,
          'gemini-3.1-flash-lite',
          'low'
        );
        existing = { id, has_password: 0 };
      } else if (avatarUrl) {
        db.prepare("UPDATE users SET avatar_url = COALESCE(avatar_url, ?), updated_at = datetime('now') WHERE id = ?").run(
          avatarUrl,
          existing.id
        );
      }

      const user = getUserById(existing.id)!;
      const preferences = getUserPreferences(existing.id);
      const token = signAuthToken({ id: user.id, email: user.email, role: user.role }, rememberMe !== false);
      setAuthCookie(res, token, rememberMe !== false, req);

      await getOrCreateSqlUser({
        externalId: decoded.uid || user.id,
        email: user.email,
        name: user.name,
        hasPassword: Boolean(user.hasPassword),
        role: user.role,
        plan: user.plan,
        adCredits: user.adCredits,
        avatarUrl: user.avatarUrl ?? null,
      });

      res.json({ user, preferences, token, firebaseUid: decoded.uid });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Firebase authentication failed';
      logSystemError('/api/auth/firebase', msg);
      res.status(401).json({ error: `Unable to verify Google Sign-In session (${msg}).` });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    clearAuthCookie(res, req);
    res.json({ success: true });
  });

  app.post('/api/auth/forgot-password', async (req, res) => {
    const { email } = req.body as { email?: string };
    const normalizedEmail = (email || '').trim().toLowerCase();
    if (!normalizedEmail) {
      return res.status(400).json({ error: 'Email is required.' });
    }
    let row = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail) as { id: string } | undefined;
    if (!row) {
      const hydrated = await hydrateUserFromCloudSql(normalizedEmail);
      if (hydrated) {
        row = { id: hydrated.id };
      }
    }
    if (!row) {
      return res.json({
        message: 'If an account matches that email, a password reset token has been generated.',
      });
    }
    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    db.prepare('INSERT INTO password_resets (token, user_id, expires_at) VALUES (?, ?, ?)').run(
      token,
      row.id,
      expiresAt
    );
    res.json({
      message: 'Password reset token generated. Enter this token below to set a new password (expires in 30 minutes).',
      resetToken: token,
    });
  });

  app.post('/api/auth/reset-password', async (req, res) => {
    const { token, newPassword } = req.body as { token?: string; newPassword?: string };
    if (!token || !newPassword || newPassword.length < 8) {
      return res.status(400).json({ error: 'Valid reset token and new password (min 8 chars) are required.' });
    }
    const row = db
      .prepare('SELECT token, user_id, expires_at, used FROM password_resets WHERE token = ?')
      .get(token) as { token: string; user_id: string; expires_at: string; used: number } | undefined;

    if (!row || row.used || new Date(row.expires_at).getTime() < Date.now()) {
      return res.status(400).json({ error: 'Reset token is invalid or expired.' });
    }
    const passwordHash = await hashPassword(newPassword);
    db.prepare("UPDATE users SET password_hash = ?, has_password = 1, updated_at = datetime('now') WHERE id = ?").run(
      passwordHash,
      row.user_id
    );
    db.prepare('UPDATE password_resets SET used = 1 WHERE token = ?').run(token);
    const updatedUser = getUserById(row.user_id);
    if (updatedUser) {
      await updateSqlUserPassword(updatedUser.email, passwordHash);
    }
    res.json({ message: 'Password updated successfully. You may now sign in.' });
  });

  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
    const preferences = getUserPreferences(req.user!.id);
    res.json({ user: req.user, preferences });
  });

  app.patch('/api/profile', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { name, currentPassword, newPassword } = req.body as {
      name?: string;
      currentPassword?: string;
      newPassword?: string;
    };
    const userId = req.user!.id;

    if (name && name.trim().length >= 2) {
      db.prepare("UPDATE users SET name = ?, updated_at = datetime('now') WHERE id = ?").run(name.trim(), userId);
    }

    let nextHash: string | null = null;
    if (newPassword) {
      if (newPassword.length < 8) {
        return res.status(400).json({ error: 'New password must be at least 8 characters.' });
      }
      const row = db
        .prepare('SELECT password_hash, has_password FROM users WHERE id = ?')
        .get(userId) as { password_hash: string; has_password?: number };
      const requiresCurrent = (row.has_password ?? 1) === 1;
      if (requiresCurrent && (!currentPassword || !(await comparePassword(currentPassword, row.password_hash)))) {
        return res.status(400).json({ error: 'Current password is incorrect.' });
      }
      nextHash = await hashPassword(newPassword);
      db.prepare(
        "UPDATE users SET password_hash = ?, has_password = 1, updated_at = datetime('now') WHERE id = ?"
      ).run(nextHash, userId);
    }

    const updatedUser = getUserById(userId)!;
    await getOrCreateSqlUser({
      externalId: updatedUser.id,
      email: updatedUser.email,
      name: updatedUser.name,
      ...(nextHash ? { passwordHash: nextHash, hasPassword: true } : {}),
      role: updatedUser.role,
      plan: updatedUser.plan,
      adCredits: updatedUser.adCredits,
      avatarUrl: updatedUser.avatarUrl ?? null,
    });

    res.json({ user: updatedUser });
  });

  app.patch('/api/preferences', requireAuth, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const current = getUserPreferences(userId);
    const body = req.body as Partial<UserPreferences>;

    const next: UserPreferences = {
      theme: body.theme === 'light' || body.theme === 'dark' ? body.theme : current.theme,
      defaultModel: typeof body.defaultModel === 'string' && body.defaultModel ? body.defaultModel : current.defaultModel,
      language: typeof body.language === 'string' && body.language.trim() ? body.language.trim().slice(0, 32) : current.language,
      memoryEnabled: typeof body.memoryEnabled === 'boolean' ? body.memoryEnabled : current.memoryEnabled,
      thinkingMode: body.thinkingMode === 'low' || body.thinkingMode === 'medium' || body.thinkingMode === 'high' ? body.thinkingMode : current.thinkingMode,
      voiceName: typeof body.voiceName === 'string' && body.voiceName ? body.voiceName : current.voiceName,
    };

    db.prepare(
      `INSERT INTO user_preferences (user_id, theme, default_model, language, memory_enabled, thinking_mode, voice_name, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET
         theme = excluded.theme,
         default_model = excluded.default_model,
         language = excluded.language,
         memory_enabled = excluded.memory_enabled,
         thinking_mode = excluded.thinking_mode,
         voice_name = excluded.voice_name,
         updated_at = datetime('now')`
    ).run(
      userId,
      next.theme,
      next.defaultModel,
      next.language,
      next.memoryEnabled ? 1 : 0,
      next.thinkingMode,
      next.voiceName
    );

    res.json({ preferences: next });
  });

  // ==========================================
  // CONVERSATIONS & CHAT STREAMING
  // ==========================================
  app.get('/api/conversations', requireAuth, (req: AuthenticatedRequest, res) => {
    const q = ((req.query.q as string) || '').trim();
    const userId = req.user!.id;

    let rows;
    if (q) {
      const like = `%${q}%`;
      rows = db
        .prepare(
          `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) as message_count
           FROM conversations c
           WHERE c.user_id = ? AND (
             c.title LIKE ? OR EXISTS (
               SELECT 1 FROM messages m2 WHERE m2.conversation_id = c.id AND m2.content LIKE ?
             )
           )
           ORDER BY c.updated_at DESC LIMIT 100`
        )
        .all(userId, like, like);
    } else {
      rows = db
        .prepare(
          `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) as message_count
           FROM conversations c
           WHERE c.user_id = ?
           ORDER BY c.updated_at DESC LIMIT 100`
        )
        .all(userId);
    }

    res.json({
      conversations: (rows as Array<Record<string, unknown>>).map((r) => ({
        id: r.id,
        userId: r.user_id,
        title: r.title,
        modelId: r.model_id,
        language: r.language,
        researchMode: Boolean(r.research_mode),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        messageCount: r.message_count ?? 0,
      })),
    });
  });

  app.post('/api/conversations', requireAuth, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const prefs = getUserPreferences(userId);
    const { title, modelId, language, researchMode } = req.body as {
      title?: string;
      modelId?: string;
      language?: LanguagePreference;
      researchMode?: boolean;
    };
    const id = newId();
    db.prepare(
      'INSERT INTO conversations (id, user_id, title, model_id, language, research_mode) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(
      id,
      userId,
      (title || 'New Conversation').trim().slice(0, 120),
      modelId || prefs.defaultModel,
      language || prefs.language,
      researchMode ? 1 : 0
    );

    const row = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as Record<string, unknown>;
    res.status(201).json({
      conversation: {
        id: row.id,
        userId: row.user_id,
        title: row.title,
        modelId: row.model_id,
        language: row.language,
        researchMode: Boolean(row.research_mode),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        messageCount: 0,
      },
    });
  });

  app.patch('/api/conversations/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const { id } = req.params;
    const existing = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(id, userId) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return res.status(404).json({ error: 'Conversation not found.' });

    const { title, modelId, language, researchMode } = req.body as {
      title?: string;
      modelId?: string;
      language?: LanguagePreference;
      researchMode?: boolean;
    };

    db.prepare(
      `UPDATE conversations
       SET title = ?, model_id = ?, language = ?, research_mode = ?, updated_at = datetime('now')
       WHERE id = ? AND user_id = ?`
    ).run(
      title !== undefined ? title.trim().slice(0, 120) : (existing.title as string),
      modelId !== undefined ? modelId : (existing.model_id as string),
      language !== undefined ? language : (existing.language as string),
      researchMode !== undefined ? (researchMode ? 1 : 0) : (existing.research_mode as number),
      id,
      userId
    );

    const updated = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as Record<string, unknown>;
    res.json({
      conversation: {
        id: updated.id,
        userId: updated.user_id,
        title: updated.title,
        modelId: updated.model_id,
        language: updated.language,
        researchMode: Boolean(updated.research_mode),
        createdAt: updated.created_at,
        updatedAt: updated.updated_at,
      },
    });
  });

  app.delete('/api/conversations/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const result = db
      .prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.user!.id);
    if (result.changes === 0) return res.status(404).json({ error: 'Conversation not found.' });
    res.json({ success: true });
  });

  app.get('/api/conversations/:id/messages', requireAuth, (req: AuthenticatedRequest, res) => {
    const conv = db
      .prepare('SELECT id FROM conversations WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user!.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });

    const rows = db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(req.params.id, req.user!.id) as Array<Record<string, unknown>>;

    res.json({
      messages: rows.map((r) => ({
        id: r.id,
        conversationId: r.conversation_id,
        role: r.role,
        content: r.content,
        modelId: r.model_id,
        provider: r.provider,
        citations: JSON.parse((r.citations_json as string) || '[]'),
        attachments: JSON.parse((r.attachments_json as string) || '[]'),
        tokensUsed: r.tokens_used,
        latencyMs: r.latency_ms,
        feedback: r.feedback,
        createdAt: r.created_at,
      })),
    });
  });

  app.post('/api/chat/stream', requireAuth, async (req: AuthenticatedRequest, res) => {
    const user = req.user!;

    const {
      conversationId,
      message,
      modelId,
      language,
      learningMode,
      thinkingMode,
      researchMode,
      mapsMode,
      imageMode,
      imageAspectRatio,
      imageStyle,
      imageEngine,
      userLocation,
      systemRole,
      attachments,
      editMessageId,
      regenerateFromAssistantId,
    } = req.body as {
      conversationId?: string;
      message?: string;
      modelId?: string;
      language?: LanguagePreference;
      learningMode?: boolean;
      thinkingMode?: ThinkingMode;
      researchMode?: boolean;
      mapsMode?: boolean;
      imageMode?: boolean;
      imageAspectRatio?: string;
      imageStyle?: string;
      imageEngine?: string;
      userLocation?: { lat: number; lng: number };
      systemRole?: string;
      attachments?: AttachmentPayload[];
      editMessageId?: string;
      regenerateFromAssistantId?: string;
    };

    const limits = getPlanLimits(user.plan);
    const usedToday = getDailyMessageUsage(user.id);
    if (usedToday >= limits.dailyMessages) {
      if (user.adCredits > 0) {
        db.prepare(
          "UPDATE users SET ad_credits = CASE WHEN ad_credits > 0 THEN ad_credits - 1 ELSE 0 END, updated_at = datetime('now') WHERE id = ?"
        ).run(user.id);
      } else {
        return res.status(429).json({
          error: `Daily limit of ${limits.dailyMessages} messages reached for your ${user.plan} plan. Claim free Ad Credits or upgrade on the Plans & Pay page.`,
        });
      }
    }

    const trimmedMsg = (message || '').trim();
    if (!regenerateFromAssistantId && !trimmedMsg && (!attachments || attachments.length === 0)) {
      return res.status(400).json({ error: 'Message content or attachment is required.' });
    }
    if (trimmedMsg.length > 32000) {
      return res.status(400).json({ error: 'Message exceeds maximum length of 32,000 characters.' });
    }

    const prefs = getUserPreferences(user.id);

    let activeConvId = conversationId || '';
    if (!activeConvId) {
      activeConvId = newId();
      const autoTitle = trimmedMsg ? trimmedMsg.slice(0, 56) + (trimmedMsg.length > 56 ? '...' : '') : 'New Conversation';
      db.prepare(
        'INSERT INTO conversations (id, user_id, title, model_id, language, research_mode) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        activeConvId,
        user.id,
        autoTitle,
        modelId || prefs.defaultModel,
        language || prefs.language,
        researchMode ? 1 : 0
      );
    } else {
      const owns = db
        .prepare('SELECT id, title FROM conversations WHERE id = ? AND user_id = ?')
        .get(activeConvId, user.id) as { id: string; title: string } | undefined;
      if (!owns) return res.status(404).json({ error: 'Conversation not found.' });
      if (owns.title === 'New Conversation' && trimmedMsg) {
        const autoTitle = trimmedMsg.slice(0, 56) + (trimmedMsg.length > 56 ? '...' : '');
        db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(autoTitle, activeConvId);
      }
    }

    if (editMessageId) {
      const target = db
        .prepare('SELECT rowid FROM messages WHERE id = ? AND conversation_id = ? AND user_id = ?')
        .get(editMessageId, activeConvId, user.id) as { rowid: number } | undefined;
      if (target) {
        db.prepare('DELETE FROM messages WHERE conversation_id = ? AND user_id = ? AND rowid >= ?').run(
          activeConvId,
          user.id,
          target.rowid
        );
      }
    } else if (regenerateFromAssistantId) {
      const target = db
        .prepare('SELECT rowid FROM messages WHERE id = ? AND conversation_id = ? AND user_id = ?')
        .get(regenerateFromAssistantId, activeConvId, user.id) as { rowid: number } | undefined;
      if (target) {
        db.prepare('DELETE FROM messages WHERE conversation_id = ? AND user_id = ? AND rowid >= ?').run(
          activeConvId,
          user.id,
          target.rowid
        );
      }
    }

    let userMsgId = '';
    if (!regenerateFromAssistantId) {
      userMsgId = newId();
      const sanitizedAttachments = (attachments || []).map((a) => ({
        name: a.name,
        mimeType: a.mimeType,
        size: a.size,
        base64: a.mimeType.startsWith('image/') ? a.base64 : undefined,
        extractedText: a.extractedText,
      }));
      db.prepare(
        `INSERT INTO messages (id, conversation_id, user_id, role, content, attachments_json)
         VALUES (?, ?, ?, 'user', ?, ?)`
      ).run(userMsgId, activeConvId, user.id, trimmedMsg, JSON.stringify(sanitizedAttachments));
    }

    const historyRows = db
      .prepare('SELECT role, content, attachments_json FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY rowid ASC')
      .all(activeConvId, user.id) as Array<{ role: 'user' | 'assistant' | 'system'; content: string; attachments_json: string }>;

    const contextMessages = historyRows.slice(-12).map((r) => ({
      role: r.role,
      content: r.content,
      attachments: JSON.parse(r.attachments_json || '[]') as AttachmentPayload[],
    }));

    const latestUserContext = contextMessages.filter((m) => m.role === 'user').slice(-1)[0];
    const latestUserPrompt = trimmedMsg || latestUserContext?.content || '';
    const directImageAttachment =
      (attachments || []).find((a) => (a.base64 || a.dataUrl) && a.mimeType.startsWith('image/')) ||
      (latestUserContext?.attachments || []).find((a) => (a.base64 || a.dataUrl) && a.mimeType.startsWith('image/'));

    const recentConversationImage = [...contextMessages]
      .reverse()
      .flatMap((m) => m.attachments || [])
      .find((a) => (a.base64 || a.dataUrl) && a.mimeType?.startsWith('image/'));

    const imageIntent = detectChatImageIntent(
      latestUserPrompt,
      Boolean(directImageAttachment),
      Boolean(recentConversationImage)
    );
    const activeImageReference =
      directImageAttachment || (imageIntent.editMode ? recentConversationImage : undefined);
    const shouldGenerateImage =
      Boolean(imageMode) ||
      (!researchMode && !mapsMode && !learningMode && imageIntent.isImageRequest);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const sendEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    sendEvent({ type: 'meta', conversationId: activeConvId, userMessageId: userMsgId });

    if (shouldGenerateImage && latestUserPrompt.trim()) {
      let reservation: GenerationReservation | null = null;
      const start = Date.now();
      const aspectRatio = imageAspectRatio || imageIntent.aspectRatio || '1:1';
      const promptText = imageIntent.isImageRequest ? imageIntent.cleanedPrompt : latestUserPrompt.trim();
      const featureId: FeatureId = activeImageReference ? 'image_editing' : 'image_generation';

      try {
        reservation = reserveGenerationSlot({
          userId: user.id,
          userPlan: user.plan,
          featureId,
        });

        sendEvent({
          type: 'image_status',
          status: 'generating',
          prompt: promptText,
          aspectRatio,
        });

        let refBase64 = activeImageReference?.base64;
        if (!refBase64 && activeImageReference?.dataUrl) {
          const commaIdx = activeImageReference.dataUrl.indexOf(',');
          if (commaIdx >= 0) refBase64 = activeImageReference.dataUrl.slice(commaIdx + 1);
        }
        const previousSvgMarkup =
          activeImageReference?.mimeType === 'image/svg+xml' && refBase64
            ? Buffer.from(refBase64, 'base64').toString('utf8')
            : undefined;

        const result = await generateStudioVisual({
          prompt: promptText,
          aspectRatio,
          quality: 'hd',
          style: imageStyle || 'Natural',
          model: imageEngine || 'auto',
          skipEnhance: false,
          referenceImageBase64:
            activeImageReference?.mimeType === 'image/svg+xml' ? undefined : refBase64,
          referenceImageMimeType:
            activeImageReference?.mimeType === 'image/svg+xml' ? undefined : activeImageReference?.mimeType,
          previousSvgMarkup,
        });

        const finalized = finalizeGenerationSuccess(reservation);
        const imageId = newId();
        db.prepare(
          `INSERT INTO generated_images (id, user_id, prompt, enhanced_prompt, provider, aspect_ratio, quality, mime_type, data_url)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          imageId,
          user.id,
          promptText,
          result.enhancedPrompt,
          result.provider,
          aspectRatio,
          'hd',
          result.mimeType,
          result.dataUrl
        );

        void recordSqlMediaCreation({
          externalUserId: user.id,
          email: user.email,
          name: user.name,
          kind: 'image',
          model: result.provider,
          prompt: promptText,
          aspectRatio,
          mimeType: result.mimeType,
          dataUrl: result.dataUrl,
          notes: result.enhancedPrompt,
        }).catch(() => {});

        const latencyMs = Date.now() - start;
        recordAiUsage({
          userId: user.id,
          modelId: result.provider,
          provider: result.provider.startsWith('openai') ? 'openai' : 'gemini',
          endpoint: featureId === 'image_editing' ? 'chat-image-edit' : 'chat-image',
          tokensUsed: 500,
          latencyMs,
          status: 'ok',
        });

        const generatedAttachment: AttachmentPayload = {
          id: imageId,
          name: `nexora-${imageId.slice(0, 8)}.${result.mimeType === 'image/svg+xml' ? 'svg' : 'png'}`,
          mimeType: result.mimeType,
          size: result.dataUrl.length,
          dataUrl: result.dataUrl,
          isGeneratedImage: true,
          provider: result.provider,
          aspectRatio,
          prompt: promptText,
        };

        const caption = activeImageReference
          ? `Here is your edited image for "${promptText}".`
          : `Here is your image for "${promptText}".`;

        const assistantMsgId = newId();
        db.prepare(
          `INSERT INTO messages (id, conversation_id, user_id, role, content, model_id, provider, citations_json, attachments_json, tokens_used, latency_ms)
           VALUES (?, ?, ?, 'assistant', ?, ?, ?, '[]', ?, 500, ?)`
        ).run(
          assistantMsgId,
          activeConvId,
          user.id,
          caption,
          result.provider,
          result.provider.startsWith('openai') ? 'openai' : 'gemini',
          JSON.stringify([generatedAttachment]),
          latencyMs
        );
        db.prepare("UPDATE conversations SET updated_at = datetime('now'), model_id = ? WHERE id = ?").run(
          result.provider,
          activeConvId
        );

        sendEvent({ type: 'image', attachment: generatedAttachment });
        sendEvent({ type: 'delta', text: caption });
        sendEvent({
          type: 'done',
          conversationId: activeConvId,
          assistantMessageId: assistantMsgId,
          modelId: result.provider,
          provider: result.provider.startsWith('openai') ? 'openai' : 'gemini',
          tokensUsed: 500,
          latencyMs,
          adCredits: finalized.adCredits,
          quotas: getUserFeatureQuotas(user.id, user.plan),
        });
      } catch (err) {
        const errMsg = formatProviderError(err);
        let refundedBalance: number | undefined;
        if (reservation) {
          try {
            refundedBalance = refundGenerationReservation(reservation, errMsg).adCredits;
          } catch {
            // ignore
          }
        }
        logSystemError('/api/chat/stream:image', errMsg, user.id);
        sendEvent({
          type: 'error',
          message: reservation ? `${errMsg} (Reserved ${reservation.creditsReserved} credits refunded.)` : errMsg,
          refunded: Boolean(reservation),
          adCredits: refundedBalance,
        });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    const memories = prefs.memoryEnabled ? await retrieveRelevantMemories(user.id, latestUserPrompt, 5) : [];

    let fullText = '';
    let finalCitations: unknown[] = [];
    let tokensUsed = 0;
    let latencyMs = 0;
    let modelUsed = modelId || prefs.defaultModel;
    let providerUsed = 'gemini';

    try {
      for await (const ev of streamUnifiedChat({
        modelId: modelId || prefs.defaultModel,
        messages: contextMessages,
        language: language || prefs.language,
        learningMode: Boolean(learningMode),
        thinkingMode: thinkingMode || prefs.thinkingMode,
        researchMode: Boolean(researchMode),
        mapsMode: Boolean(mapsMode),
        userLocation,
        systemRole,
        memories: memories.map((m) => `[${m.category}] ${m.content}`),
        signal: abortController.signal,
      })) {
        if (ev.type === 'delta' && ev.text) {
          fullText += ev.text;
          sendEvent({ type: 'delta', text: ev.text });
        } else if (ev.type === 'citations' && ev.citations) {
          finalCitations = ev.citations;
          sendEvent({ type: 'citations', citations: ev.citations });
        } else if (ev.type === 'notice' && ev.message) {
          sendEvent({ type: 'notice', message: ev.message });
        } else if (ev.type === 'error' && ev.message) {
          logSystemError('/api/chat/stream', ev.message, user.id);
          sendEvent({ type: 'error', message: ev.message });
          recordAiUsage({
            userId: user.id,
            modelId: modelUsed,
            provider: providerUsed,
            endpoint: 'chat',
            tokensUsed: 0,
            latencyMs: 0,
            status: 'error',
          });
          res.end();
          return;
        } else if (ev.type === 'done') {
          tokensUsed = ev.tokensUsed || Math.ceil(fullText.length / 4);
          latencyMs = ev.latencyMs || 0;
          modelUsed = ev.modelUsed || modelUsed;
          providerUsed = ev.providerUsed || providerUsed;
        }
      }

      const assistantMsgId = newId();
      if (fullText.trim()) {
        db.prepare(
          `INSERT INTO messages (id, conversation_id, user_id, role, content, model_id, provider, citations_json, tokens_used, latency_ms)
           VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, ?, ?)`
        ).run(
          assistantMsgId,
          activeConvId,
          user.id,
          fullText,
          modelUsed,
          providerUsed,
          JSON.stringify(finalCitations),
          tokensUsed,
          latencyMs
        );
        db.prepare("UPDATE conversations SET updated_at = datetime('now'), model_id = ? WHERE id = ?").run(
          modelUsed,
          activeConvId
        );
        recordAiUsage({
          userId: user.id,
          modelId: modelUsed,
          provider: providerUsed,
          endpoint: 'chat',
          tokensUsed,
          latencyMs,
          status: 'ok',
        });
        if (latestUserPrompt) {
          void maybeExtractMemory(user.id, latestUserPrompt);
        }
      }

      sendEvent({
        type: 'done',
        conversationId: activeConvId,
        assistantMessageId: assistantMsgId,
        modelId: modelUsed,
        provider: providerUsed,
        tokensUsed,
        latencyMs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Streaming failed';
      logSystemError('/api/chat/stream', msg, user.id);
      sendEvent({ type: 'error', message: msg });
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  app.post('/api/messages/:id/feedback', requireAuth, (req: AuthenticatedRequest, res) => {
    const { rating, comment } = req.body as { rating?: 'up' | 'down'; comment?: string };
    if (rating !== 'up' && rating !== 'down') {
      return res.status(400).json({ error: 'Rating must be up or down.' });
    }
    const msg = db
      .prepare('SELECT id FROM messages WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user!.id);
    if (!msg) return res.status(404).json({ error: 'Message not found.' });

    db.prepare('UPDATE messages SET feedback = ? WHERE id = ?').run(rating, req.params.id);
    db.prepare('INSERT INTO user_feedback (id, user_id, message_id, rating, comment) VALUES (?, ?, ?, ?, ?)').run(
      newId(),
      req.user!.id,
      req.params.id,
      rating,
      comment || null
    );
    res.json({ success: true });
  });

  // ==========================================
  // CHAT FILE ATTACHMENT TEXT EXTRACTION
  // ==========================================
  app.post('/api/chat/extract-attachment', requireAuth, upload.single('file'), async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
      const { originalname, mimetype, size, buffer } = req.file;

      if (mimetype.startsWith('image/')) {
        return res.json({
          attachment: {
            name: originalname,
            mimeType: mimetype,
            size,
            base64: buffer.toString('base64'),
          },
        });
      }

      const extractedText = await extractDocumentText(buffer, originalname, mimetype);
      res.json({
        attachment: {
          name: originalname,
          mimeType: mimetype,
          size,
          extractedText: extractedText.slice(0, 32000),
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to parse attachment';
      logSystemError('/api/chat/extract-attachment', msg, req.user?.id);
      res.status(400).json({ error: msg });
    }
  });

  // ==========================================
  // DAILY USAGE QUOTAS & CREDIT TRANSACTIONS
  // ==========================================
  app.get('/api/usage/quotas', requireAuth, (req: AuthenticatedRequest, res) => {
    const user = req.user!;
    const quotas = getUserFeatureQuotas(user.id, user.plan);
    const recentTransactions = db
      .prepare(
        `SELECT id, user_id as userId, request_id as requestId, feature_id as featureId,
                transaction_type as transactionType, credits, status, note, created_at as createdAt
         FROM ai_credit_transactions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 30`
      )
      .all(user.id);
    const recentRequests = db
      .prepare(
        `SELECT id, user_id as userId, feature_id as featureId, request_id as requestId,
                status, credits_reserved as creditsReserved, error_message as errorMessage,
                created_at as createdAt, completed_at as completedAt
         FROM generation_requests WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 30`
      )
      .all(user.id);
    res.json({
      quotas,
      recentTransactions,
      recentRequests,
    });
  });

  // ==========================================
  // VOICE AI (TTS & TRANSCRIPTION)
  // ==========================================
  app.post('/api/voice/tts', requireAuth, async (req: AuthenticatedRequest, res) => {
    let reservation: GenerationReservation | null = null;
    try {
      const user = req.user!;
      const { text, voiceName, requestId } = req.body as { text?: string; voiceName?: string; requestId?: string };
      if (!text || !text.trim()) return res.status(400).json({ error: 'Text is required for TTS.' });

      const headerReqId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined;
      reservation = reserveGenerationSlot({
        userId: user.id,
        userPlan: user.plan,
        featureId: 'text_to_speech',
        requestId: requestId || headerReqId,
      });

      const start = Date.now();
      const result = await synthesizeSpeechWav(text.trim(), voiceName);
      const finalized = finalizeGenerationSuccess(reservation);

      recordAiUsage({
        userId: user.id,
        modelId: 'gemini-3.8-flash-lite-tts',
        provider: 'gemini',
        endpoint: 'voice-tts',
        tokensUsed: Math.ceil(text.length / 4),
        latencyMs: Date.now() - start,
      });
      res.json({
        ...result,
        requestId: reservation.requestId,
        adCredits: finalized.adCredits,
        quotas: getUserFeatureQuotas(user.id, user.plan),
      });
    } catch (err) {
      if (sendUsageControlError(res, err)) return;
      const msg = err instanceof Error ? err.message : 'TTS failed';
      let refundedBalance: number | undefined;
      if (reservation) {
        try {
          refundedBalance = refundGenerationReservation(reservation, msg).adCredits;
        } catch {
          // ignore secondary refund error
        }
      }
      logSystemError('/api/voice/tts', msg, req.user?.id);
      res.status(500).json({
        error: reservation ? `${msg} (Reserved ${reservation.creditsReserved} credits refunded.)` : msg,
        refunded: Boolean(reservation),
        adCredits: refundedBalance,
      });
    }
  });

  app.post('/api/voice/transcribe', requireAuth, upload.single('audio'), async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'Audio recording is required.' });
      const start = Date.now();
      const text = await transcribeAudioBuffer(req.file.buffer.toString('base64'), req.file.mimetype || 'audio/webm');
      recordAiUsage({
        userId: req.user!.id,
        modelId: 'gemini-3.5-transcribe',
        provider: 'gemini',
        endpoint: 'voice-stt',
        tokensUsed: Math.ceil(text.length / 4),
        latencyMs: Date.now() - start,
      });
      res.json({ text });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Audio transcription failed';
      logSystemError('/api/voice/transcribe', msg, req.user?.id);
      res.status(500).json({ error: msg });
    }
  });

  // ==========================================
  // IMAGE STUDIO
  // ==========================================
  app.get('/api/images', requireAuth, (req: AuthenticatedRequest, res) => {
    const rows = db
      .prepare('SELECT * FROM generated_images WHERE user_id = ? ORDER BY created_at DESC LIMIT 60')
      .all(req.user!.id) as Array<Record<string, unknown>>;

    res.json({
      images: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        prompt: r.prompt,
        enhancedPrompt: r.enhanced_prompt,
        provider: r.provider,
        aspectRatio: r.aspect_ratio,
        quality: r.quality,
        mimeType: r.mime_type,
        dataUrl: r.data_url,
        createdAt: r.created_at,
      })),
      activeMode: process.env.OPENAI_API_KEY
        ? 'openai-dall-e-3'
        : process.env.ENABLE_PAID_GEMINI_IMAGE === 'true'
        ? 'gemini-3.1-flash-lite-image'
        : 'gemini-4-hydrogen-vector-studio',
    });
  });

  app.post('/api/images/enhance-prompt', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { prompt, style } = req.body as { prompt?: string; style?: string };
      if (!prompt || !prompt.trim()) {
        return res.status(400).json({ error: 'Prompt is required.' });
      }
      const enhancedPrompt = await enhanceImagePrompt(prompt.trim(), style);
      res.json({ enhancedPrompt });
    } catch (err) {
      res.status(500).json({ error: formatProviderError(err) });
    }
  });

  app.post('/api/images/generate', requireAuth, async (req: AuthenticatedRequest, res) => {
    let reservation: GenerationReservation | null = null;
    try {
      const user = req.user!;
      const {
        prompt,
        aspectRatio,
        quality,
        style,
        model,
        imageSize,
        useSearchGrounding,
        skipEnhance,
        referenceImageBase64,
        referenceImageMimeType,
        requestId,
        featureId: requestedFeatureId,
      } = req.body as {
        prompt?: string;
        aspectRatio?: string;
        quality?: string;
        style?: string;
        model?: string;
        imageSize?: '1K' | '2K' | '4K';
        useSearchGrounding?: boolean;
        skipEnhance?: boolean;
        referenceImageBase64?: string;
        referenceImageMimeType?: string;
        requestId?: string;
        featureId?: FeatureId;
      };

      if (!prompt || prompt.trim().length < 3) {
        return res.status(400).json({ error: 'Please describe the visual you want to generate.' });
      }

      const featureId: FeatureId =
        requestedFeatureId === 'image_editing' || Boolean(referenceImageBase64)
          ? 'image_editing'
          : 'image_generation';
      const headerReqId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined;

      reservation = reserveGenerationSlot({
        userId: user.id,
        userPlan: user.plan,
        featureId,
        requestId: requestId || headerReqId,
      });

      const start = Date.now();
      const previousSvgMarkup =
        referenceImageMimeType === 'image/svg+xml' && referenceImageBase64
          ? Buffer.from(referenceImageBase64, 'base64').toString('utf8')
          : undefined;
      const result = await generateStudioVisual({
        prompt: prompt.trim(),
        aspectRatio: aspectRatio || '1:1',
        quality: quality || 'hd',
        style: style || 'Natural',
        model,
        imageSize,
        useSearchGrounding: Boolean(useSearchGrounding),
        skipEnhance: skipEnhance === true,
        referenceImageBase64: referenceImageMimeType === 'image/svg+xml' ? undefined : referenceImageBase64,
        referenceImageMimeType: referenceImageMimeType === 'image/svg+xml' ? undefined : referenceImageMimeType,
        previousSvgMarkup,
      });

      const finalized = finalizeGenerationSuccess(reservation);

      const id = newId();
      db.prepare(
        `INSERT INTO generated_images (id, user_id, prompt, enhanced_prompt, provider, aspect_ratio, quality, mime_type, data_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        user.id,
        prompt.trim(),
        result.enhancedPrompt,
        result.provider,
        aspectRatio || '1:1',
        imageSize || quality || 'standard',
        result.mimeType,
        result.dataUrl
      );

      void recordSqlMediaCreation({
        externalUserId: user.id,
        email: user.email,
        name: user.name,
        kind: 'image',
        model: result.provider,
        prompt: prompt.trim(),
        aspectRatio: aspectRatio || '1:1',
        mimeType: result.mimeType,
        dataUrl: result.dataUrl,
        notes: result.enhancedPrompt,
      }).catch(() => {});

      recordAiUsage({
        userId: user.id,
        modelId: result.provider,
        provider: result.provider.startsWith('openai') ? 'openai' : 'gemini',
        endpoint: featureId === 'image_editing' ? 'image-edit' : 'image-studio',
        tokensUsed: 500,
        latencyMs: Date.now() - start,
      });

      const created = db.prepare('SELECT * FROM generated_images WHERE id = ?').get(id) as Record<string, unknown>;
      res.status(201).json({
        image: {
          id: created.id,
          userId: created.user_id,
          prompt: created.prompt,
          enhancedPrompt: created.enhanced_prompt,
          provider: created.provider,
          aspectRatio: created.aspect_ratio,
          quality: created.quality,
          mimeType: created.mime_type,
          dataUrl: created.data_url,
          createdAt: created.created_at,
        },
        requestId: reservation.requestId,
        adCredits: finalized.adCredits,
        quotas: getUserFeatureQuotas(user.id, user.plan),
      });
    } catch (err) {
      if (sendUsageControlError(res, err)) return;
      const msg = formatProviderError(err);
      let refundedBalance: number | undefined;
      if (reservation) {
        try {
          refundedBalance = refundGenerationReservation(reservation, msg).adCredits;
        } catch {
          // ignore
        }
      }
      logSystemError('/api/images/generate', msg, req.user?.id);
      res.status(500).json({
        error: reservation ? `${msg} (Reserved ${reservation.creditsReserved} credits refunded.)` : msg,
        refunded: Boolean(reservation),
        adCredits: refundedBalance,
      });
    }
  });

  app.delete('/api/images/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const result = db
      .prepare('DELETE FROM generated_images WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.user!.id);
    if (result.changes === 0) return res.status(404).json({ error: 'Image not found.' });
    res.json({ success: true });
  });

  // ==========================================
  // VIDEO, MUSIC & MEDIA STUDIO
  // ==========================================
  app.get('/api/media/library', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const kind = typeof req.query.kind === 'string' ? req.query.kind : undefined;
      const items = await listSqlMediaCreations(req.user!.email, kind);
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to load media library.' });
    }
  });

  app.post('/api/media/video', requireAuth, async (req: AuthenticatedRequest, res) => {
    let reservation: GenerationReservation | null = null;
    try {
      const user = req.user!;
      const { prompt, aspectRatio, duration, imageBase64, imageMimeType, requestId, featureId: requestedFeatureId } =
        req.body as {
          prompt?: string;
          aspectRatio?: '16:9' | '9:16';
          duration?: number;
          imageBase64?: string;
          imageMimeType?: string;
          requestId?: string;
          featureId?: FeatureId;
        };
      if (!prompt || prompt.trim().length < 3) {
        return res.status(400).json({ error: 'Enter a prompt describing the video scene or animation.' });
      }

      const allowedVideoFeatures: FeatureId[] = ['video_generation', 'image_to_video', 'text_to_video'];
      const featureId: FeatureId =
        requestedFeatureId && allowedVideoFeatures.includes(requestedFeatureId)
          ? requestedFeatureId
          : imageBase64
          ? 'image_to_video'
          : 'text_to_video';
      const headerReqId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined;

      reservation = reserveGenerationSlot({
        userId: user.id,
        userPlan: user.plan,
        featureId,
        requestId: requestId || headerReqId,
      });

      const start = Date.now();
      const video = await generateOmniVideo({
        prompt: prompt.trim(),
        aspectRatio,
        duration,
        imageBase64,
        imageMimeType,
      });

      const finalized = finalizeGenerationSuccess(reservation);

      const saved = await recordSqlMediaCreation({
        externalUserId: user.id,
        email: user.email,
        name: user.name,
        kind: 'video',
        model: video.model,
        prompt: prompt.trim(),
        aspectRatio: aspectRatio === '9:16' ? '9:16' : '16:9',
        mimeType: video.mimeType,
        dataUrl: video.dataUrl,
      }).catch(() => null);

      recordAiUsage({
        userId: user.id,
        modelId: video.model,
        provider: 'gemini',
        endpoint: featureId,
        tokensUsed: 1200,
        latencyMs: Date.now() - start,
      });

      res.status(201).json({
        item: saved || {
          id: newId(),
          kind: 'video',
          model: video.model,
          prompt: prompt.trim(),
          aspectRatio: aspectRatio === '9:16' ? '9:16' : '16:9',
          mimeType: video.mimeType,
          dataUrl: video.dataUrl,
          createdAt: new Date().toISOString(),
        },
        requestId: reservation.requestId,
        adCredits: finalized.adCredits,
        quotas: getUserFeatureQuotas(user.id, user.plan),
      });
    } catch (err) {
      if (sendUsageControlError(res, err)) return;
      const msg = formatProviderError(err);
      let refundedBalance: number | undefined;
      if (reservation) {
        try {
          refundedBalance = refundGenerationReservation(reservation, msg).adCredits;
        } catch {
          // ignore
        }
      }
      logSystemError('/api/media/video', msg, req.user?.id);
      res.status(500).json({
        error: reservation ? `${msg} (Reserved ${reservation.creditsReserved} credits refunded.)` : msg,
        refunded: Boolean(reservation),
        adCredits: refundedBalance,
      });
    }
  });

  app.post('/api/media/music', requireAuth, async (req: AuthenticatedRequest, res) => {
    let reservation: GenerationReservation | null = null;
    try {
      const user = req.user!;
      const { prompt, model, imageBase64, imageMimeType, requestId } = req.body as {
        prompt?: string;
        model?: 'lyria-3-clip-preview' | 'lyria-3-pro-preview';
        imageBase64?: string;
        imageMimeType?: string;
        requestId?: string;
      };
      if (!prompt || prompt.trim().length < 3) {
        return res.status(400).json({ error: 'Describe the genre, tempo, mood, or vocals for your track.' });
      }

      const headerReqId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined;
      reservation = reserveGenerationSlot({
        userId: user.id,
        userPlan: user.plan,
        featureId: 'music_generation',
        requestId: requestId || headerReqId,
      });

      const start = Date.now();
      const track = await generateLyriaMusic({
        prompt: prompt.trim(),
        model,
        imageBase64,
        imageMimeType,
      });

      const finalized = finalizeGenerationSuccess(reservation);

      const saved = await recordSqlMediaCreation({
        externalUserId: user.id,
        email: user.email,
        name: user.name,
        kind: 'music',
        model: track.model,
        prompt: prompt.trim(),
        mimeType: track.mimeType,
        dataUrl: track.dataUrl,
        notes: track.lyrics,
      }).catch(() => null);

      recordAiUsage({
        userId: user.id,
        modelId: track.model,
        provider: 'gemini',
        endpoint: 'music-studio',
        tokensUsed: 900,
        latencyMs: Date.now() - start,
      });

      res.status(201).json({
        item: saved || {
          id: newId(),
          kind: 'music',
          model: track.model,
          prompt: prompt.trim(),
          mimeType: track.mimeType,
          dataUrl: track.dataUrl,
          notes: track.lyrics,
          createdAt: new Date().toISOString(),
        },
        requestId: reservation.requestId,
        adCredits: finalized.adCredits,
        quotas: getUserFeatureQuotas(user.id, user.plan),
      });
    } catch (err) {
      if (sendUsageControlError(res, err)) return;
      const msg = formatProviderError(err);
      let refundedBalance: number | undefined;
      if (reservation) {
        try {
          refundedBalance = refundGenerationReservation(reservation, msg).adCredits;
        } catch {
          // ignore
        }
      }
      logSystemError('/api/media/music', msg, req.user?.id);
      res.status(500).json({
        error: reservation ? `${msg} (Reserved ${reservation.creditsReserved} credits refunded.)` : msg,
        refunded: Boolean(reservation),
        adCredits: refundedBalance,
      });
    }
  });

  // ==========================================
  // GOOGLE MAPS PLATFORM & GROUNDING EXPLORER
  // ==========================================
  app.get('/api/maps/config', requireAuth, (_req, res) => {
    res.json({
      apiKey: process.env.VITE_GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '',
    });
  });

  app.post('/api/maps/explore', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { query, lat, lng } = req.body as { query?: string; lat?: number; lng?: number };
      if (!query || query.trim().length < 2) {
        return res.status(400).json({ error: 'Enter a place, neighborhood, or route query.' });
      }
      const start = Date.now();
      const result = await exploreMapsPlaces({
        query: query.trim(),
        lat: typeof lat === 'number' ? lat : undefined,
        lng: typeof lng === 'number' ? lng : undefined,
      });
      recordAiUsage({
        userId: req.user!.id,
        modelId: 'gemini-4-hydrogen',
        provider: 'gemini',
        endpoint: 'maps-explore',
        tokensUsed: 400,
        latencyMs: Date.now() - start,
      });
      res.json(result);
    } catch (err) {
      const msg = formatProviderError(err);
      logSystemError('/api/maps/explore', msg, req.user?.id);
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/maps/bookmarks', requireAuth, async (req: AuthenticatedRequest, res) => {
    const bookmarks = await listSqlMapBookmarks(req.user!.email);
    res.json({ bookmarks });
  });

  app.post('/api/maps/bookmarks', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { title, address, lat, lng, mapsUri, notes } = req.body as {
        title?: string;
        address?: string;
        lat?: number;
        lng?: number;
        mapsUri?: string;
        notes?: string;
      };
      if (!title || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(400).json({ error: 'Place title and valid coordinates are required.' });
      }
      const saved = await saveSqlMapBookmark({
        externalUserId: req.user!.id,
        email: req.user!.email,
        name: req.user!.name,
        title: title.trim(),
        address,
        lat: lat!,
        lng: lng!,
        mapsUri,
        notes,
      });
      res.status(201).json({ bookmark: saved });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to save bookmark.' });
    }
  });

  app.delete('/api/maps/bookmarks/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
    const idNum = Number(req.params.id);
    if (!Number.isFinite(idNum)) return res.status(400).json({ error: 'Invalid bookmark id.' });
    const removed = await deleteSqlMapBookmark(req.user!.email, idNum);
    res.json({ success: removed });
  });

  // ==========================================
  // NEXORA STARFALL ARCADE LEADERBOARD
  // ==========================================
  app.get('/api/games/scores', requireAuth, async (_req, res) => {
    const scores = await listSqlGameScores(15);
    res.json({ scores });
  });

  app.post('/api/games/scores', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { score, wave, playerName } = req.body as {
        score?: number;
        wave?: number;
        playerName?: string;
      };
      if (typeof score !== 'number' || score < 0) {
        return res.status(400).json({ error: 'Valid score is required.' });
      }
      const saved = await saveSqlGameScore({
        externalUserId: req.user!.id,
        email: req.user!.email,
        name: (playerName || req.user!.name || 'Pilot').trim().slice(0, 80),
        score,
        wave: typeof wave === 'number' && wave >= 1 ? wave : 1,
      });
      res.status(201).json({ entry: saved });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to record score.' });
    }
  });

  // ==========================================
  // DOCUMENT INTELLIGENCE & RAG
  // ==========================================
  app.get('/api/documents', requireAuth, (req: AuthenticatedRequest, res) => {
    const rows = db
      .prepare(
        `SELECT uf.id, uf.user_id, uf.filename, uf.mime_type, uf.size_bytes, uf.summary, uf.created_at,
                (SELECT COUNT(*) FROM document_chunks dc WHERE dc.file_id = uf.id) as chunk_count
         FROM uploaded_files uf
         WHERE uf.user_id = ?
         ORDER BY uf.created_at DESC`
      )
      .all(req.user!.id) as Array<Record<string, unknown>>;

    res.json({
      documents: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        filename: r.filename,
        mimeType: r.mime_type,
        sizeBytes: r.size_bytes,
        summary: r.summary,
        chunkCount: r.chunk_count,
        createdAt: r.created_at,
      })),
    });
  });

  app.post('/api/documents/upload', requireAuth, upload.single('file'), async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'Please select a file to upload.' });
      const { originalname, mimetype, size, buffer } = req.file;
      const userId = req.user!.id;

      const extractedText = await extractDocumentText(buffer, originalname, mimetype);
      if (!extractedText) {
        return res.status(400).json({ error: 'No readable text could be extracted from this file.' });
      }

      let summary = '';
      try {
        const sumRes = await generateStructuredText({
          modelId: 'gemini-3.1-flash-lite',
          prompt: `Provide a crisp 3-5 bullet executive summary of this document (${originalname}). Base it strictly on the text:\n\n${extractedText.slice(0, 20000)}`,
        });
        summary = sumRes.text;
      } catch {
        summary = extractedText.slice(0, 320) + (extractedText.length > 320 ? '...' : '');
      }

      const fileId = newId();
      db.prepare(
        'INSERT INTO uploaded_files (id, user_id, filename, mime_type, size_bytes, extracted_text, summary) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(fileId, userId, originalname, mimetype, size, extractedText, summary);

      const chunkCount = await indexDocumentChunks({ fileId, userId, text: extractedText });

      res.status(201).json({
        document: {
          id: fileId,
          userId,
          filename: originalname,
          mimeType: mimetype,
          sizeBytes: size,
          summary,
          chunkCount,
          createdAt: new Date().toISOString(),
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Document ingestion failed';
      logSystemError('/api/documents/upload', msg, req.user!.id);
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/documents/query', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user!.id;
      const { fileIds, question, mode } = req.body as {
        fileIds?: string[];
        question?: string;
        mode?: 'qa' | 'report' | 'compare' | 'spreadsheet';
      };
      if (!fileIds || fileIds.length === 0) {
        return res.status(400).json({ error: 'Select at least one document to analyze.' });
      }
      const queryText = (question || 'Summarize key findings, metrics, and risks.').trim();
      const chunks = await retrieveRelevantChunks({ userId, fileIds, query: queryText, topK: 8 });
      if (chunks.length === 0) {
        return res.status(404).json({ error: 'No indexed document sections found for the selected files.' });
      }

      const contextBlock = chunks
        .map((c, idx) => `[Source ${idx + 1} | ${c.filename} | ${c.sectionLabel}]\n${c.content}`)
        .join('\n\n---\n\n');

      const modeInstruction =
        mode === 'compare'
          ? 'Compare and contrast the selected documents explicitly, citing each filename and section.'
          : mode === 'spreadsheet'
          ? 'Analyze numerical trends, totals, anomalies, and column structure from the tabular excerpts.'
          : mode === 'report'
          ? 'Produce a structured executive report with Overview, Key Evidence, Data Points, and Actionable Recommendations.'
          : 'Answer the question strictly using the retrieved document excerpts. If the information is not present in the excerpts, state that clearly.';

      const result = await generateStructuredText({
        modelId: 'gemini-4-hydrogen',
        thinkingMode: 'high',
        systemInstruction: `You are Nexora Document Intelligence. ${modeInstruction} Always cite sources inline like [Source 1]. Never fabricate facts not present in the excerpts.`,
        prompt: `Retrieved Excerpts:\n${contextBlock}\n\nUser Request: ${queryText}`,
      });

      recordAiUsage({
        userId,
        modelId: 'gemini-4-hydrogen',
        provider: 'gemini',
        endpoint: 'document-rag',
        tokensUsed: result.tokensUsed,
        latencyMs: result.latencyMs,
      });

      res.json({
        answer: result.text,
        sources: chunks.map((c, i) => ({
          index: i + 1,
          filename: c.filename,
          sectionLabel: c.sectionLabel,
          excerpt: c.content.slice(0, 260) + (c.content.length > 260 ? '...' : ''),
          score: Number(c.score.toFixed(3)),
        })),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Document query failed';
      logSystemError('/api/documents/query', msg, req.user!.id);
      res.status(500).json({ error: msg });
    }
  });

  app.delete('/api/documents/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const result = db
      .prepare('DELETE FROM uploaded_files WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.user!.id);
    if (result.changes === 0) return res.status(404).json({ error: 'Document not found.' });
    res.json({ success: true });
  });

  // ==========================================
  // LONG-TERM PRIVATE MEMORY
  // ==========================================
  app.get('/api/memories', requireAuth, (req: AuthenticatedRequest, res) => {
    const rows = db
      .prepare('SELECT id, user_id, category, content, created_at, updated_at FROM user_memories WHERE user_id = ? ORDER BY updated_at DESC')
      .all(req.user!.id) as Array<Record<string, unknown>>;
    res.json({
      memories: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        category: r.category,
        content: r.content,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    });
  });

  app.post('/api/memories', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { category, content } = req.body as { category?: string; content?: string };
    const cleanContent = (content || '').trim();
    if (!cleanContent || cleanContent.length < 4) {
      return res.status(400).json({ error: 'Memory content must be at least 4 characters.' });
    }
    const validCat = ['preference', 'project', 'fact', 'instruction'].includes(category || '') ? category! : 'fact';
    const embedding = await generateEmbedding(cleanContent);
    const id = newId();
    db.prepare(
      'INSERT INTO user_memories (id, user_id, category, content, embedding_json) VALUES (?, ?, ?, ?, ?)'
    ).run(id, req.user!.id, validCat, cleanContent, embedding ? JSON.stringify(embedding) : null);

    const row = db.prepare('SELECT id, user_id, category, content, created_at, updated_at FROM user_memories WHERE id = ?').get(id) as Record<string, unknown>;
    res.status(201).json({
      memory: {
        id: row.id,
        userId: row.user_id,
        category: row.category,
        content: row.content,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    });
  });

  app.patch('/api/memories/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { content, category } = req.body as { content?: string; category?: string };
    const existing = db
      .prepare('SELECT * FROM user_memories WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user!.id) as Record<string, unknown> | undefined;
    if (!existing) return res.status(404).json({ error: 'Memory not found.' });

    const nextContent = (content ?? (existing.content as string)).trim();
    const nextCat = ['preference', 'project', 'fact', 'instruction'].includes(category || '')
      ? category!
      : (existing.category as string);
    const embedding = await generateEmbedding(nextContent);

    db.prepare(
      "UPDATE user_memories SET category = ?, content = ?, embedding_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
    ).run(
      nextCat,
      nextContent,
      embedding ? JSON.stringify(embedding) : (existing.embedding_json as string | null),
      req.params.id,
      req.user!.id
    );

    res.json({ success: true });
  });

  app.delete('/api/memories/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const result = db
      .prepare('DELETE FROM user_memories WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.user!.id);
    if (result.changes === 0) return res.status(404).json({ error: 'Memory not found.' });
    res.json({ success: true });
  });

  // ==========================================
  // AI TOOLS MARKETPLACE (15 WORKFLOWS)
  // ==========================================
  app.get('/api/tools', (_req, res) => {
    res.json({
      tools: AI_TOOLS_CATALOG.map(({ buildPrompt: _bp, ...rest }) => rest),
    });
  });

  app.post('/api/tools/:toolId/run', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const tool = AI_TOOLS_CATALOG.find((t) => t.id === req.params.toolId);
      if (!tool) return res.status(404).json({ error: 'Tool not found.' });

      const inputs = (req.body.inputs || {}) as Record<string, string>;
      for (const f of tool.fields) {
        if (f.required && !String(inputs[f.key] || '').trim()) {
          return res.status(400).json({ error: `${f.label} is required.` });
        }
      }

      const { system, prompt } = tool.buildPrompt(inputs);
      const result = await generateStructuredText({
        modelId: 'gemini-4-hydrogen',
        systemInstruction: system,
        prompt,
        useSearch: Boolean(tool.useSearch),
        thinkingMode: tool.thinkingMode || 'medium',
      });

      recordAiUsage({
        userId: req.user!.id,
        modelId: 'gemini-4-hydrogen',
        provider: 'gemini',
        endpoint: `tool:${tool.id}`,
        tokensUsed: result.tokensUsed,
        latencyMs: result.latencyMs,
      });

      res.json({
        output: result.text,
        citations: result.citations,
        tokensUsed: result.tokensUsed,
        latencyMs: result.latencyMs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Tool execution failed';
      logSystemError('/api/tools/run', msg, req.user!.id);
      res.status(500).json({ error: msg });
    }
  });

  // ==========================================
  // CODING WORKSPACE
  // ==========================================
  app.get('/api/workspace/projects', requireAuth, (req: AuthenticatedRequest, res) => {
    const rows = db
      .prepare('SELECT * FROM coding_projects WHERE user_id = ? ORDER BY updated_at DESC')
      .all(req.user!.id) as Array<Record<string, unknown>>;

    res.json({
      projects: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        name: r.name,
        description: r.description,
        files: JSON.parse((r.files_json as string) || '[]'),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    });
  });

  app.post('/api/workspace/projects', requireAuth, (req: AuthenticatedRequest, res) => {
    const { name, description, files } = req.body as {
      name?: string;
      description?: string;
      files?: Array<{ path: string; language: string; content: string }>;
    };
    const id = newId();
    const defaultFiles =
      files && files.length > 0
        ? files
        : [
            {
              path: 'index.html',
              language: 'html',
              content: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Nexora Sandbox</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #09090B; color: #fff; display: grid; place-items: center; min-height: 100vh; }
    .card { padding: 2rem; border-radius: 16px; border: 1px solid rgba(255,255,255,0.14); background: #141416; max-width: 460px; text-align: center; }
    button { margin-top: 1rem; padding: 0.6rem 1.25rem; border-radius: 8px; border: none; background: #ffffff; color: #09090B; cursor: pointer; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Nexora Sandbox Preview</h2>
    <p id="status">Interactive browser sandbox ready.</p>
    <button onclick="document.getElementById('status').textContent = 'Executed safely inside sandboxed iframe at ' + new Date().toLocaleTimeString()">Run Action</button>
  </div>
</body>
</html>`,
            },
          ];

    db.prepare('INSERT INTO coding_projects (id, user_id, name, description, files_json) VALUES (?, ?, ?, ?, ?)').run(
      id,
      req.user!.id,
      (name || 'Untitled Project').trim(),
      (description || '').trim(),
      JSON.stringify(defaultFiles)
    );

    const row = db.prepare('SELECT * FROM coding_projects WHERE id = ?').get(id) as Record<string, unknown>;
    res.status(201).json({
      project: {
        id: row.id,
        userId: row.user_id,
        name: row.name,
        description: row.description,
        files: JSON.parse(row.files_json as string),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    });
  });

  app.patch('/api/workspace/projects/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const existing = db
      .prepare('SELECT * FROM coding_projects WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user!.id) as Record<string, unknown> | undefined;
    if (!existing) return res.status(404).json({ error: 'Project not found.' });

    const { name, description, files } = req.body as {
      name?: string;
      description?: string;
      files?: Array<{ path: string; language: string; content: string }>;
    };

    db.prepare(
      "UPDATE coding_projects SET name = ?, description = ?, files_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
    ).run(
      name ?? (existing.name as string),
      description ?? (existing.description as string),
      files ? JSON.stringify(files) : (existing.files_json as string),
      req.params.id,
      req.user!.id
    );
    res.json({ success: true });
  });

  app.delete('/api/workspace/projects/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const result = db
      .prepare('DELETE FROM coding_projects WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.user!.id);
    if (result.changes === 0) return res.status(404).json({ error: 'Project not found.' });
    res.json({ success: true });
  });

  app.post('/api/workspace/assist', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { action, language, code, instruction } = req.body as {
        action: 'generate' | 'explain' | 'debug' | 'optimize';
        language: string;
        code: string;
        instruction: string;
      };
      const prompts: Record<string, string> = {
        generate: `Generate clean, complete ${language} code for: ${instruction}\n\nExisting file context:\n\`\`\`${language}\n${code}\n\`\`\`\nReturn the updated complete code inside a fenced \`\`\`${language} block followed by brief notes.`,
        explain: `Explain this ${language} code clearly, covering architecture, data flow, and edge cases:\n\n\`\`\`${language}\n${code}\n\`\`\`\nAdditional focus: ${instruction || 'General walkthrough'}`,
        debug: `Find bugs, race conditions, security flaws, and type errors in this ${language} code. Provide the fixed complete code inside a \`\`\`${language} block.\n\nIssue description: ${instruction || 'General audit'}\n\n\`\`\`${language}\n${code}\n\`\`\``,
        optimize: `Refactor and optimize this ${language} code for clarity, maintainability, and performance. Provide the refactored code inside a \`\`\`${language} block.\n\nGoals: ${instruction || 'Clean refactoring'}\n\n\`\`\`${language}\n${code}\n\`\`\``,
      };

      const result = await generateStructuredText({
        modelId: 'gemini-4-hydrogen',
        thinkingMode: 'high',
        systemInstruction: 'You are a principal software architect inside Nexora Coding Workspace. Never run untrusted code on the server.',
        prompt: prompts[action] || prompts.generate,
      });

      recordAiUsage({
        userId: req.user!.id,
        modelId: 'gemini-4-hydrogen',
        provider: 'gemini',
        endpoint: `workspace:${action}`,
        tokensUsed: result.tokensUsed,
        latencyMs: result.latencyMs,
      });

      res.json({ output: result.text, tokensUsed: result.tokensUsed, latencyMs: result.latencyMs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Workspace assistant failed';
      logSystemError('/api/workspace/assist', msg, req.user!.id);
      res.status(500).json({ error: msg });
    }
  });

  // ==========================================
  // USER DASHBOARD SUMMARY
  // ==========================================
  app.get('/api/dashboard/summary', requireAuth, (req: AuthenticatedRequest, res) => {
    const user = req.user!;
    const convCount = (db.prepare('SELECT COUNT(*) as c FROM conversations WHERE user_id = ?').get(user.id) as { c: number }).c;
    const msgCount = (db.prepare('SELECT COUNT(*) as c FROM messages WHERE user_id = ?').get(user.id) as { c: number }).c;
    const imgCount = (db.prepare('SELECT COUNT(*) as c FROM generated_images WHERE user_id = ?').get(user.id) as { c: number }).c;
    const docCount = (db.prepare('SELECT COUNT(*) as c FROM uploaded_files WHERE user_id = ?').get(user.id) as { c: number }).c;
    const projCount = (db.prepare('SELECT COUNT(*) as c FROM coding_projects WHERE user_id = ?').get(user.id) as { c: number }).c;
    const memCount = (db.prepare('SELECT COUNT(*) as c FROM user_memories WHERE user_id = ?').get(user.id) as { c: number }).c;

    const usageAgg = db
      .prepare('SELECT COALESCE(SUM(tokens_used), 0) as tokens, COALESCE(AVG(latency_ms), 0) as latency FROM ai_usage WHERE user_id = ?')
      .get(user.id) as { tokens: number; latency: number };

    const modelBreakdown = db
      .prepare(
        `SELECT model_id as modelId, COUNT(*) as requests, COALESCE(SUM(tokens_used), 0) as tokens, CAST(COALESCE(AVG(latency_ms), 0) AS INTEGER) as avgLatencyMs
         FROM ai_usage WHERE user_id = ? GROUP BY model_id ORDER BY requests DESC`
      )
      .all(user.id);

    const recentUsage = db
      .prepare('SELECT id, endpoint, model_id, tokens_used, created_at FROM ai_usage WHERE user_id = ? ORDER BY created_at DESC LIMIT 10')
      .all(user.id) as Array<{ id: string; endpoint: string; model_id: string; tokens_used: number; created_at: string }>;

    const limits = getPlanLimits(user.plan);

    res.json({
      summary: {
        totalConversations: convCount,
        totalMessages: msgCount,
        totalTokens: usageAgg.tokens,
        avgLatencyMs: Math.round(usageAgg.latency),
        totalImages: imgCount,
        totalDocuments: docCount,
        totalProjects: projCount,
        totalMemories: memCount,
        dailyQuotaUsed: getDailyMessageUsage(user.id),
        dailyQuotaLimit: limits.dailyMessages,
        imageQuotaUsed: getMonthlyImageUsage(user.id),
        imageQuotaLimit: limits.monthlyImages,
        modelBreakdown,
        recentActivity: recentUsage.map((u) => ({
          id: u.id,
          action: u.endpoint,
          detail: `${u.model_id} · ${u.tokens_used} tokens`,
          createdAt: u.created_at,
        })),
      },
    });
  });

  // ==========================================
  // PROTECTED ADMIN PANEL
  // ==========================================
  app.get('/api/admin/overview', requireAdmin, (_req: AuthenticatedRequest, res) => {
    const users = db
      .prepare('SELECT id, email, name, role, plan, ad_credits as adCredits, created_at FROM users ORDER BY created_at DESC')
      .all();

    const usageTotals = db
      .prepare(
        'SELECT COUNT(*) as totalRequests, COALESCE(SUM(tokens_used), 0) as totalTokens, CAST(COALESCE(AVG(latency_ms), 0) AS INTEGER) as avgLatencyMs FROM ai_usage'
      )
      .get();

    const errorLogs = db
      .prepare('SELECT id, user_id, route, error_message, severity, created_at FROM error_logs ORDER BY created_at DESC LIMIT 40')
      .all();

    const auditLogs = db
      .prepare(
        `SELECT a.id, u.email as adminEmail, a.action, a.target, a.created_at
         FROM admin_audit_logs a JOIN users u ON u.id = a.admin_user_id
         ORDER BY a.created_at DESC LIMIT 30`
      )
      .all();

    const dbStats = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;

    res.json({
      users,
      providers: getProviderStatuses(),
      usageTotals,
      errorLogs,
      auditLogs,
      settings: getPlatformSettings(),
      storageBytes: dbStats,
    });
  });

  app.patch('/api/admin/users/:id', requireAdmin, (req: AuthenticatedRequest, res) => {
    const { role, plan } = req.body as { role?: UserRole; plan?: PlanTier };
    const target = db.prepare('SELECT id, email, role, plan FROM users WHERE id = ?').get(req.params.id) as
      | { id: string; email: string; role: UserRole; plan: PlanTier }
      | undefined;
    if (!target) return res.status(404).json({ error: 'User not found.' });

    const nextRole = role === 'admin' || role === 'user' ? role : target.role;
    const validPlans: PlanTier[] = ['free', 'starter', 'pro', 'premium', 'ultra'];
    const nextPlan = plan && validPlans.includes(plan) ? plan : target.plan;

    db.prepare("UPDATE users SET role = ?, plan = ?, updated_at = datetime('now') WHERE id = ?").run(
      nextRole,
      nextPlan,
      target.id
    );
    db.prepare('INSERT INTO admin_audit_logs (id, admin_user_id, action, target) VALUES (?, ?, ?, ?)').run(
      newId(),
      req.user!.id,
      `Updated role=${nextRole}, plan=${nextPlan}`,
      target.email
    );
    res.json({ success: true });
  });

  app.patch('/api/admin/settings', requireAdmin, (req: AuthenticatedRequest, res) => {
    const current = getPlatformSettings();
    const updated = { ...current, ...req.body };
    db.prepare(
      "INSERT INTO system_settings (key, value_json, updated_at) VALUES ('platform', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')"
    ).run(JSON.stringify(updated));
    db.prepare('INSERT INTO admin_audit_logs (id, admin_user_id, action, target) VALUES (?, ?, ?, ?)').run(
      newId(),
      req.user!.id,
      'Updated platform settings',
      'system_settings'
    );
    res.json({ settings: updated });
  });

  // ==========================================
  // ADMIN DAILY USAGE & AI CREDIT CONTROL PANEL
  // ==========================================
  app.get('/api/admin/usage-control', requireAdmin, (_req: AuthenticatedRequest, res) => {
    const settings = getUsageControlSettings();
    const users = db
      .prepare('SELECT id, email, name, role, plan, ad_credits as adCredits, created_at FROM users ORDER BY created_at DESC')
      .all();

    const userLimitOverrides = db
      .prepare(
        `SELECT ufl.id, ufl.user_id as userId, u.email as userEmail, ufl.feature_id as featureId,
                ufl.daily_limit as dailyLimit, ufl.updated_at as updatedAt
         FROM user_feature_limits ufl JOIN users u ON u.id = ufl.user_id
         ORDER BY ufl.updated_at DESC`
      )
      .all();

    const usageHistory = db
      .prepare(
        `SELECT dfu.id, dfu.user_id as userId, u.email as userEmail, u.name as userName,
                dfu.feature_id as featureId, dfu.usage_date as usageDate,
                dfu.successful_generations as successfulGenerations, dfu.updated_at as updatedAt
         FROM daily_feature_usage dfu JOIN users u ON u.id = dfu.user_id
         ORDER BY dfu.usage_date DESC, dfu.updated_at DESC LIMIT 100`
      )
      .all();

    const recentRequests = db
      .prepare(
        `SELECT gr.id, gr.user_id as userId, u.email as userEmail, u.name as userName,
                gr.feature_id as featureId, gr.request_id as requestId, gr.status,
                gr.credits_reserved as creditsReserved, gr.error_message as errorMessage,
                gr.created_at as createdAt, gr.completed_at as completedAt
         FROM generation_requests gr JOIN users u ON u.id = gr.user_id
         ORDER BY gr.created_at DESC, gr.rowid DESC LIMIT 80`
      )
      .all();

    const failedRequests = db
      .prepare(
        `SELECT gr.id, gr.user_id as userId, u.email as userEmail, u.name as userName,
                gr.feature_id as featureId, gr.request_id as requestId, gr.status,
                gr.credits_reserved as creditsReserved, gr.error_message as errorMessage,
                gr.created_at as createdAt, gr.completed_at as completedAt
         FROM generation_requests gr JOIN users u ON u.id = gr.user_id
         WHERE gr.status IN ('failed', 'refunded')
         ORDER BY gr.created_at DESC, gr.rowid DESC LIMIT 80`
      )
      .all();

    const transactions = db
      .prepare(
        `SELECT act.id, act.user_id as userId, u.email as userEmail, u.name as userName,
                act.request_id as requestId, act.feature_id as featureId,
                act.transaction_type as transactionType, act.credits, act.status,
                act.note, act.created_at as createdAt
         FROM ai_credit_transactions act JOIN users u ON u.id = act.user_id
         ORDER BY act.created_at DESC, act.rowid DESC LIMIT 100`
      )
      .all();

    res.json({
      featuresMeta: GENERATION_FEATURES,
      settings,
      users,
      userLimitOverrides,
      usageHistory,
      recentRequests,
      failedRequests,
      transactions,
    });
  });

  app.patch('/api/admin/usage-control/settings', requireAdmin, (req: AuthenticatedRequest, res) => {
    const body = req.body as Partial<UsageControlSettings>;
    const updated = saveUsageControlSettings(body);
    db.prepare('INSERT INTO admin_audit_logs (id, admin_user_id, action, target) VALUES (?, ?, ?, ?)').run(
      newId(),
      req.user!.id,
      `Updated usage control (limit=${updated.defaultDailyLimit}, cost=${updated.defaultCreditCost}, tz=${updated.timezone})`,
      'usage_control'
    );
    res.json({ settings: updated });
  });

  app.post('/api/admin/usage-control/users/:id/credits', requireAdmin, (req: AuthenticatedRequest, res) => {
    const { delta, note } = req.body as { delta?: number; note?: string };
    const parsedDelta = Math.trunc(Number(delta));
    if (!Number.isFinite(parsedDelta) || parsedDelta === 0) {
      return res.status(400).json({ error: 'Provide a non-zero credit adjustment delta.' });
    }
    const target = db.prepare('SELECT id, email, ad_credits FROM users WHERE id = ?').get(req.params.id) as
      | { id: string; email: string; ad_credits: number }
      | undefined;
    if (!target) return res.status(404).json({ error: 'User not found.' });

    db.exec('BEGIN IMMEDIATE;');
    let nextCredits = target.ad_credits;
    try {
      const fresh = db.prepare('SELECT ad_credits FROM users WHERE id = ?').get(target.id) as { ad_credits: number };
      nextCredits = Math.max(0, fresh.ad_credits + parsedDelta);
      const actualDelta = nextCredits - fresh.ad_credits;
      db.prepare("UPDATE users SET ad_credits = ?, updated_at = datetime('now') WHERE id = ?").run(
        nextCredits,
        target.id
      );
      const adjId = newId();
      db.prepare(
        `INSERT INTO ai_credit_transactions (id, user_id, request_id, feature_id, transaction_type, credits, status, note)
         VALUES (?, ?, ?, 'admin_adjust', 'admin_adjust', ?, 'completed', ?)`
      ).run(
        newId(),
        target.id,
        `admin:${adjId}`,
        actualDelta,
        (note || `Admin credit adjustment (${actualDelta >= 0 ? '+' : ''}${actualDelta})`).slice(0, 240)
      );
      db.prepare('INSERT INTO admin_audit_logs (id, admin_user_id, action, target) VALUES (?, ?, ?, ?)').run(
        newId(),
        req.user!.id,
        `Adjusted AI credits by ${actualDelta >= 0 ? '+' : ''}${actualDelta} (new=${nextCredits})`,
        target.email
      );
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // ignore
      }
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to adjust credits.' });
    }
    res.json({ adCredits: nextCredits });
  });

  app.patch('/api/admin/usage-control/users/:id/limits', requireAdmin, (req: AuthenticatedRequest, res) => {
    const { featureId, dailyLimit } = req.body as { featureId?: string; dailyLimit?: number | null };
    if (!featureId || !isValidFeatureId(featureId)) {
      return res.status(400).json({ error: 'Valid featureId is required.' });
    }
    const target = db.prepare('SELECT id, email FROM users WHERE id = ?').get(req.params.id) as
      | { id: string; email: string }
      | undefined;
    if (!target) return res.status(404).json({ error: 'User not found.' });

    if (dailyLimit === null || dailyLimit === undefined || dailyLimit < 0) {
      db.prepare('DELETE FROM user_feature_limits WHERE user_id = ? AND feature_id = ?').run(target.id, featureId);
      db.prepare('INSERT INTO admin_audit_logs (id, admin_user_id, action, target) VALUES (?, ?, ?, ?)').run(
        newId(),
        req.user!.id,
        `Cleared custom limit for ${featureId}`,
        target.email
      );
      return res.json({ cleared: true });
    }

    const cleanLimit = Math.floor(Number(dailyLimit));
    db.prepare(
      `INSERT INTO user_feature_limits (id, user_id, feature_id, daily_limit, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id, feature_id) DO UPDATE SET
         daily_limit = excluded.daily_limit,
         updated_at = datetime('now')`
    ).run(newId(), target.id, featureId, cleanLimit);

    db.prepare('INSERT INTO admin_audit_logs (id, admin_user_id, action, target) VALUES (?, ?, ?, ?)').run(
      newId(),
      req.user!.id,
      `Set custom daily limit ${featureId}=${cleanLimit}`,
      target.email
    );
    res.json({ featureId, dailyLimit: cleanLimit });
  });

  // ==========================================
  // VITE DEV MIDDLEWARE OR PRODUCTION STATIC
  // ==========================================
  if (!isProd) {
    const vitePromise = createViteServer({
      server: {
        middlewareMode: true,
        ...(process.env.DISABLE_HMR === 'true' ? { hmr: false } : {}),
      },
      appType: 'spa',
    });
    vitePromise.catch((err) => {
      console.error('Vite dev server initialization error:', err);
    });
    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);
  const liveWss = new WebSocketServer({ noServer: true });

  const parseWsToken = (req: http.IncomingMessage, url: URL): string | null => {
    const qToken = url.searchParams.get('token');
    if (qToken) return qToken;
    const cookieHeader = req.headers.cookie || '';
    for (const part of cookieHeader.split(';')) {
      const [k, ...rest] = part.trim().split('=');
      if (k === 'nexora_session' || k === 'nova_session') {
        return decodeURIComponent(rest.join('='));
      }
    }
    return null;
  };

  httpServer.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/api/live-voice') return;

      const token = parseWsToken(req, url);
      const decoded = token ? verifyAuthToken(token) : null;
      const user = decoded ? getUserById(decoded.sub) : null;
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      liveWss.handleUpgrade(req, socket, head, (ws) => {
        liveWss.emit('connection', ws, req, user, url);
      });
    } catch {
      socket.destroy();
    }
  });

  liveWss.on(
    'connection',
    async (clientWs: WebSocket, _req: http.IncomingMessage, user: NonNullable<ReturnType<typeof getUserById>>, url: URL) => {
      const ai = getGeminiBetaClient();
      if (!ai) {
        clientWs.send(JSON.stringify({ type: 'error', message: 'GEMINI_API_KEY is not configured on the server.' }));
        clientWs.close();
        return;
      }

      const prefs = getUserPreferences(user.id);
      const allowedVoices = ['Zephyr', 'Kore', 'Puck', 'Charon', 'Fenrir'];
      const reqVoice = url.searchParams.get('voice') || prefs.voiceName || 'Zephyr';
      const voiceName = allowedVoices.includes(reqVoice) ? reqVoice : 'Zephyr';
      const language = url.searchParams.get('language') || prefs.language || 'auto';
      const learningMode = url.searchParams.get('learningMode') === '1' || url.searchParams.get('learningMode') === 'true';

      const memories = prefs.memoryEnabled ? await retrieveRelevantMemories(user.id, 'voice call', 4) : [];
      const systemInstruction = buildLiveVoiceSystemInstruction({
        language,
        learningMode,
        voiceName,
        memories: memories.map((m) => `[${m.category}] ${m.content}`),
      });

      const sessionStart = Date.now();
      let liveSession: Awaited<ReturnType<typeof ai.live.connect>> | null = null;
      let turnCount = 0;

      const safeSend = (payload: Record<string, unknown>) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify(payload));
        }
      };

      let clientClosedEarly = false;
      const onEarlyClose = () => {
        clientClosedEarly = true;
      };
      clientWs.once('close', onEarlyClose);

      try {
        liveSession = await ai.live.connect({
          model: 'gemini-3.8-live',
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName } },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            systemInstruction,
          },
          callbacks: {
            onopen: () => {},
            onmessage: (message: LiveServerMessage) => {
              const content = message.serverContent;
              if (content?.inputTranscription?.text) {
                safeSend({ type: 'input_transcript', text: content.inputTranscription.text });
              }
              if (content?.outputTranscription?.text) {
                safeSend({ type: 'output_transcript', text: content.outputTranscription.text });
              }
              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  safeSend({
                    type: 'audio',
                    audio: part.inlineData.data,
                    mimeType: part.inlineData.mimeType || 'audio/pcm;rate=24000',
                  });
                }
              }
              if (content?.interrupted) {
                safeSend({ type: 'interrupted' });
              }
              if (content?.turnComplete) {
                turnCount += 1;
                safeSend({ type: 'turn_complete' });
              }
            },
            onerror: (err: unknown) => {
              const msg = err instanceof Error ? err.message : 'Live voice session error';
              logSystemError('/api/live-voice', msg, user.id);
              safeSend({ type: 'error', message: msg });
            },
            onclose: () => {
              safeSend({ type: 'closed' });
            },
          },
        });
      } catch (err) {
        clientWs.off('close', onEarlyClose);
        const msg = err instanceof Error ? err.message : 'Unable to connect to live voice engine.';
        logSystemError('/api/live-voice', msg, user.id);
        safeSend({ type: 'error', message: msg });
        clientWs.close();
        return;
      }

      clientWs.off('close', onEarlyClose);
      if (clientClosedEarly || clientWs.readyState !== WebSocket.OPEN) {
        try {
          liveSession.close();
        } catch {
          // ignore close errors
        }
        return;
      }

      clientWs.on('message', (rawData) => {
        if (!liveSession) return;
        try {
          const msg = JSON.parse(rawData.toString()) as { type?: string; audio?: string; text?: string };
          if (msg.type === 'audio' && typeof msg.audio === 'string' && msg.audio.length > 0) {
            liveSession.sendRealtimeInput({
              audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
            });
          } else if (msg.type === 'audio_end') {
            liveSession.sendRealtimeInput({ audioStreamEnd: true });
          } else if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
            liveSession.sendClientContent({
              turns: [{ role: 'user', parts: [{ text: msg.text.trim() }] }],
              turnComplete: true,
            });
          }
        } catch {
          // ignore malformed client frames
        }
      });

      clientWs.on('close', () => {
        try {
          liveSession?.close();
        } catch {
          // ignore close errors
        }
        recordAiUsage({
          userId: user.id,
          modelId: 'gemini-3.8-live',
          provider: 'gemini',
          endpoint: 'live-voice',
          tokensUsed: Math.max(turnCount * 120, 0),
          latencyMs: Date.now() - sessionStart,
          status: 'ok',
        });
      });

      safeSend({ type: 'ready', voiceName, language, learningMode });
    }
  );

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Nexora AI server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
