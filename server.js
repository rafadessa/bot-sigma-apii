require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { addPlaylistToClouddy, registerIncomingClouddyEmail } = require('./clouddy');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Serve os logos hospedados na pasta /logos do repositório
app.use('/logos', express.static(path.join(__dirname, 'logos')));

// Pasta de uploads leves (imagens de confirmação de venda/renovação e fotos do chat)
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
app.use('/uploads', express.static(UPLOADS_DIR));

// Pasta de vídeos tutoriais curtos (.mp4) hospedados no VPS
const VIDEOS_DIR = path.join(__dirname, 'videos');
if (!fs.existsSync(VIDEOS_DIR)) {
  fs.mkdirSync(VIDEOS_DIR, { recursive: true });
}
app.use('/videos', express.static(VIDEOS_DIR));

// Pasta de áudios de remarketing (.mp3 / .ogg / .webm / .m4a) hospedados no VPS
const AUDIOS_DIR = path.join(__dirname, 'audios');
if (!fs.existsSync(AUDIOS_DIR)) {
  fs.mkdirSync(AUDIOS_DIR, { recursive: true });
}
app.use('/audios', express.static(AUDIOS_DIR));

app.get('/', (req, res) =>
  res.json({
    status: 'ok',
    app: 'API do José v5.52 (Trava TCL Sistema + Blindagem Watch Hub vs Downloader + Trava Clouddy)',
  })
);

// Webhook para receber os e-mails de confirmação do Clouddy via Cloudflare Email Worker
app.post('/api/webhooks/clouddy-email', (req, res) => {
  const secret = process.env.CLOUDDY_WEBHOOK_SECRET || 'clouddy_jose_secret_2026';
  if (req.headers['x-clouddy-secret'] !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const result = registerIncomingClouddyEmail(req.body || {});
  res.json(result);
});

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 35,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

const JWT_SECRET = process.env.JWT_SECRET || 'jose_super_secret_key';
const EVOLUTION_URL = (process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
const EVOLUTION_KEY = process.env.EVOLUTION_API_KEY;
const MP_ACCESS_TOKEN = process.env.MERCADO_PAGO_ACCESS_TOKEN;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

const BASE_URL = (process.env.BASE_URL || 'https://bot-streaming-jose-api.celuyv.easypanel.host').replace(/\/$/, '');

const DEFAULT_HD_PLAYER_HOSTS = [
  'http://cp04.org',
  'http://1l03.org',
  'http://kx85.org',
  'http://te10.org',
  'http://yt41.org',
];

function getResellerHdPlayerHost(reseller) {
  const custom = String(reseller?.hd_player_host || '').trim();
  if (custom) {
    return /^https?:\/\//i.test(custom) ? custom : `http://${custom}`;
  }
  const seed = String(reseller?.id || '')
    .split('')
    .reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  return DEFAULT_HD_PLAYER_HOSTS[seed % DEFAULT_HD_PLAYER_HOSTS.length];
}

const VIP_NATV_KEYS = (process.env.VIP_NATV_KEYS || '')
  .split(',')
  .map((k) => k.trim())
  .filter(Boolean);

function isVipReseller(reseller) {
  return Boolean(reseller?.natv_api_key && VIP_NATV_KEYS.includes(reseller.natv_api_key.trim()));
}

// ==========================================
// SISTEMA DE TRIAL EXATO DE 24H (ATIVADO AO CONECTAR WHATSAPP PELA 1ª VEZ)
// ==========================================
function getTrialStatus(reseller) {
  if (!reseller?.trial_expires_at) {
    return {
      active: false,
      used: Boolean(reseller?.trial_used),
      remainingSeconds: 0,
      startedAt: reseller?.trial_started_at || null,
      expiresAt: null,
    };
  }
  const expiresMs = new Date(reseller.trial_expires_at).getTime();
  const remainingSeconds = Math.max(0, Math.floor((expiresMs - Date.now()) / 1000));
  return {
    active: remainingSeconds > 0,
    used: true,
    remainingSeconds,
    startedAt: reseller.trial_started_at || null,
    expiresAt: reseller.trial_expires_at,
  };
}

function isTrialActive(reseller) {
  return getTrialStatus(reseller).active;
}

function canUseBot(reseller) {
  return isVipReseller(reseller) || isTrialActive(reseller) || Number(reseller?.wallet_balance || 0) > 0;
}

function shouldDebitBot(reseller) {
  return !isVipReseller(reseller) && !isTrialActive(reseller);
}

async function activateTrialOnFirstConnect(resellerId) {
  if (!resellerId) return null;
  try {
    const { rows } = await pool.query(
      `UPDATE resellers
       SET trial_started_at = NOW(),
           trial_expires_at = NOW() + INTERVAL '24 hours',
           trial_used = TRUE
       WHERE id = $1 AND COALESCE(trial_used, FALSE) = FALSE
       RETURNING trial_started_at, trial_expires_at`,
      [resellerId]
    );
    if (rows.length > 0) {
      console.log(`⏱️ [TRIAL 24H] Iniciado para revendedor ${resellerId} até ${rows[0].trial_expires_at}`);
      return rows[0];
    }
  } catch (err) {
    console.error('❌ [TRIAL 24H] Erro ao ativar trial:', err.message);
  }
  return null;
}

// Tabela padrão de preços (pode ser sobrescrita por revendedor em custom_prices)
const DEFAULT_PLAN_PRICES = {
  1: { 1: 29.9, 3: 74.9, 6: 149.9, 12: 279.9 },
  2: { 1: 50.0, 3: 149.9, 6: 299.9, 12: 499.9 },
  3: { 1: 70.0 },
  4: { 1: 90.0 },
};

function getResellerPrices(reseller) {
  const custom = reseller?.custom_prices;
  if (!custom || typeof custom !== 'object') return DEFAULT_PLAN_PRICES;
  return {
    1: {
      1: Number(custom?.[1]?.[1] ?? DEFAULT_PLAN_PRICES[1][1]),
      3: Number(custom?.[1]?.[3] ?? DEFAULT_PLAN_PRICES[1][3]),
      6: Number(custom?.[1]?.[6] ?? DEFAULT_PLAN_PRICES[1][6]),
      12: Number(custom?.[1]?.[12] ?? DEFAULT_PLAN_PRICES[1][12]),
    },
    2: {
      1: Number(custom?.[2]?.[1] ?? DEFAULT_PLAN_PRICES[2][1]),
      3: Number(custom?.[2]?.[3] ?? DEFAULT_PLAN_PRICES[2][3]),
      6: Number(custom?.[2]?.[6] ?? DEFAULT_PLAN_PRICES[2][6]),
      12: Number(custom?.[2]?.[12] ?? DEFAULT_PLAN_PRICES[2][12]),
    },
    3: { 1: Number(custom?.[3]?.[1] ?? DEFAULT_PLAN_PRICES[3][1]) },
    4: { 1: Number(custom?.[4]?.[1] ?? DEFAULT_PLAN_PRICES[4][1]) },
  };
}

function formatBRL(val) {
  return Number(val || 0).toFixed(2).replace('.', ',');
}

function getResellerPromoPrices(reseller) {
  const promo = reseller?.promo_prices;
  if (!promo || typeof promo !== 'object') return {};
  const parseOpt = (v) => {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  return {
    1: {
      1: parseOpt(promo?.[1]?.[1]),
      3: parseOpt(promo?.[1]?.[3]),
      6: parseOpt(promo?.[1]?.[6]),
      12: parseOpt(promo?.[1]?.[12]),
    },
    2: {
      1: parseOpt(promo?.[2]?.[1]),
      3: parseOpt(promo?.[2]?.[3]),
      6: parseOpt(promo?.[2]?.[6]),
      12: parseOpt(promo?.[2]?.[12]),
    },
    3: { 1: parseOpt(promo?.[3]?.[1]) },
    4: { 1: parseOpt(promo?.[4]?.[1]) },
  };
}

function getEffectivePlanPrice(reseller, screens, months) {
  const prices = getResellerPrices(reseller);
  const normal = prices[screens]?.[months];
  if (!normal) return null;
  if (reseller?.promo_active) {
    const promo = getResellerPromoPrices(reseller);
    const p = promo[screens]?.[months];
    if (p && p > 0) return p;
  }
  return normal;
}

function formatPlanPriceText(reseller, screens, months) {
  const prices = getResellerPrices(reseller);
  const normal = prices[screens]?.[months];
  if (!normal) return '';
  if (reseller?.promo_active) {
    const promo = getResellerPromoPrices(reseller);
    const p = promo[screens]?.[months];
    if (p && p > 0 && p !== normal) {
      return `de R$ ${formatBRL(normal)} por R$ ${formatBRL(p)} (PROMOÇÃO)`;
    }
  }
  return `R$ ${formatBRL(normal)}`;
}

const DEFAULT_FOLLOWUP_SETTINGS = {
  enabled: true,
  audience: 'all_non_active', // 'all_non_active' | 'tested_only' | 'not_tested_only' | 'app_only' | 'disabled'
  audio_voice: 'male', // 'male' | 'female'
};

function getResellerFollowupSettings(reseller) {
  const raw = reseller?.followup_settings;
  if (!raw || typeof raw !== 'object') return DEFAULT_FOLLOWUP_SETTINGS;
  const validAudiences = ['all_non_active', 'tested_only', 'not_tested_only', 'app_only', 'disabled'];
  const audience = validAudiences.includes(raw.audience) ? raw.audience : 'all_non_active';
  const enabled = audience === 'disabled' ? false : raw.enabled !== false;
  const audio_voice = raw.audio_voice === 'female' ? 'female' : 'male';
  return { enabled, audience, audio_voice };
}

const DEFAULT_APPS_CONFIG = {
  samsung: [
    { name: 'HD PLAYER', logo: `${BASE_URL}/logos/hd-player.png`, instructions: '' },
    { name: 'MAXPLAYER', logo: `${BASE_URL}/logos/maxplayer.png`, instructions: '' },
    { name: 'WATCH HUB', logo: `${BASE_URL}/logos/watch-hub.png`, instructions: '' },
  ],
  roku: [
    { name: 'PLAYER MASTER', logo: `${BASE_URL}/logos/player-master.png`, instructions: '' },
    { name: 'WATCH HUB', logo: `${BASE_URL}/logos/watch-hub.png`, instructions: '' },
    { name: 'HD PLAYER', logo: `${BASE_URL}/logos/hd-player.png`, instructions: '' },
  ],
  lg: [
    { name: 'HD PLAYER', logo: `${BASE_URL}/logos/hd-player.png`, instructions: '' },
    { name: 'MAXPLAYER', logo: `${BASE_URL}/logos/maxplayer.png`, instructions: '' },
    { name: 'TOPTV', logo: `${BASE_URL}/logos/toptv.png`, instructions: '' },
  ],
  android: [
    { name: 'LOBO PLAYER', logo: `${BASE_URL}/logos/lobo-player.png`, instructions: '' },
    { name: 'HD PLAYER', logo: `${BASE_URL}/logos/hd-player.png`, instructions: '' },
    { name: 'TXS PRO PLAYER', logo: '', instructions: 'Via app Downloader usando o código 670156' },
  ],
};

function getResellerApps(reseller, filterMaxPlayer = false) {
  const cfg = reseller?.custom_apps;
  const raw =
    cfg && typeof cfg === 'object'
      ? {
          samsung: Array.isArray(cfg.samsung) && cfg.samsung.length ? cfg.samsung : DEFAULT_APPS_CONFIG.samsung,
          roku: Array.isArray(cfg.roku) && cfg.roku.length ? cfg.roku : DEFAULT_APPS_CONFIG.roku,
          lg: Array.isArray(cfg.lg) && cfg.lg.length ? cfg.lg : DEFAULT_APPS_CONFIG.lg,
          android: Array.isArray(cfg.android) && cfg.android.length ? cfg.android : DEFAULT_APPS_CONFIG.android,
        }
      : DEFAULT_APPS_CONFIG;

  if (!filterMaxPlayer || reseller?.maxplayer_token) return raw;

  const withoutMax = (list) =>
    list.filter((a) => !String(a.name || '').toUpperCase().includes('MAXPLAYER'));

  return {
    samsung: withoutMax(raw.samsung),
    roku: withoutMax(raw.roku),
    lg: withoutMax(raw.lg),
    android: withoutMax(raw.android),
  };
}

function auth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Token não fornecido' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Token inválido' });
  }
}

// ==========================================
// 1. CADASTRO E LOGIN DE REVENDEDORES
// ==========================================
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password } = req.body;
  try {
    const hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      'INSERT INTO resellers (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, name, email, wallet_balance',
      [name, email, hash]
    );
    const user = result.rows[0];
    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ user, token });
  } catch {
    res.status(400).json({ error: 'E-mail já cadastrado ou dados inválidos' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const result = await pool.query('SELECT * FROM resellers WHERE email = $1', [email]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'E-mail ou senha incorretos' });
    }
    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        wallet_balance: user.wallet_balance,
        natv_credits: user.natv_credits,
        has_natv_key: Boolean(user.natv_api_key),
        watch_hub_code: user.watch_hub_code || '',
        has_maxplayer_token: Boolean(user.maxplayer_token),
        has_mp_token: Boolean(user.mp_access_token),
        support_whatsapp: user.support_whatsapp || '',
        bot_name: user.bot_name || 'José',
        is_vip: isVipReseller(user),
        trial: getTrialStatus(user),
      },
    });
  } catch {
    res.status(500).json({ error: 'Erro ao fazer login' });
  }
});

app.post('/api/auth/natv-login', async (req, res) => {
  const { natv_api_key } = req.body;
  if (!natv_api_key) {
    return res.status(400).json({ error: 'Informe sua Chave de API NATV' });
  }

  try {
    const cleanKey = natv_api_key.trim();
    const response = await fetch('https://revenda.pixbot.link/reseller/me', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cleanKey}`,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      return res.status(401).json({ error: 'Chave de API NATV inválida' });
    }

    const natvData = await response.json();
    const credits = Number(natvData.credits ?? 0);
    const natvName = natvData.username || natvData.name || `revenda_${natvData.id || Date.now()}`;
    const fakeEmail = `${natvName.toLowerCase().replace(/[^a-z0-9]/g, '')}@natv.jose`;

    let result = await pool.query('SELECT * FROM resellers WHERE natv_api_key = $1', [cleanKey]);
    let user = result.rows[0];

    if (!user) {
      const dummyHash = await bcrypt.hash(cleanKey, 10);
      const insert = await pool.query(
        `INSERT INTO resellers (name, email, password_hash, natv_api_key, natv_credits)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO UPDATE SET natv_api_key = $4, natv_credits = $5
         RETURNING *`,
        [natvName, fakeEmail, dummyHash, cleanKey, credits]
      );
      user = insert.rows[0];
    } else {
      const update = await pool.query(
        'UPDATE resellers SET natv_credits = $1, name = $2 WHERE id = $3 RETURNING *',
        [credits, natvName, user.id]
      );
      user = update.rows[0];
    }

    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        wallet_balance: user.wallet_balance,
        natv_credits: user.natv_credits,
        has_natv_key: true,
        watch_hub_code: user.watch_hub_code || '',
        has_maxplayer_token: Boolean(user.maxplayer_token),
        has_mp_token: Boolean(user.mp_access_token),
        support_whatsapp: user.support_whatsapp || '',
        bot_name: user.bot_name || 'José',
        is_vip: isVipReseller(user),
        trial: getTrialStatus(user),
      },
    });
  } catch (err) {
    console.error('Erro detalhado no natv-login:', err);
    res.status(500).json({ error: `Erro interno: ${err.message}` });
  }
});

// ==========================================
// 2. INTEGRAÇÕES E PERSONALIZAÇÕES DO REVENDEDOR
// ==========================================
app.post('/api/natv/validate', auth, async (req, res) => {
  const { natv_api_key } = req.body;
  try {
    const response = await fetch('https://revenda.pixbot.link/reseller/me', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${natv_api_key}`,
        'Content-Type': 'application/json',
      },
    });
    if (!response.ok) return res.status(400).json({ error: 'Chave de API NATV inválida' });

    const natvData = await response.json();
    const credits = Number(natvData.credits ?? 0);
    await pool.query(
      'UPDATE resellers SET natv_api_key = $1, natv_credits = $2 WHERE id = $3',
      [natv_api_key, credits, req.user.id]
    );
    res.json({ success: true, credits, natvData });
  } catch {
    res.status(500).json({ error: 'Erro ao conectar na API NATV' });
  }
});

const natvCreditsCache = new Map();

function parseNatvCredits(rawVal, fallback = 0) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  const parsed = Number(String(rawVal).replace(',', '.').trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

app.get('/api/reseller/sync-credits', auth, async (req, res) => {
  const userId = req.user.id;
  const forceSync = req.query.force === '1' || req.query.force === 'true';
  try {
    const r = await pool.query(
      'SELECT natv_api_key, natv_credits, wallet_balance, trial_started_at, trial_expires_at, trial_used FROM resellers WHERE id = $1',
      [userId]
    );
    const reseller = r.rows[0];
    if (!reseller) return res.status(404).json({ error: 'Revendedor não encontrado' });

    const trial = getTrialStatus(reseller);
    const cached = natvCreditsCache.get(userId);
    const cacheTtl = cached?.rateLimited ? 120000 : 180000;
    if ((!forceSync || cached?.rateLimited) && cached && Date.now() - cached.ts < cacheTtl) {
      return res.json({
        natv_credits: cached.credits,
        credits: cached.credits,
        wallet_balance: reseller.wallet_balance,
        trial,
      });
    }

    let credits = parseNatvCredits(reseller.natv_credits, 0);
    if (reseller.natv_api_key) {
      const baseUrl = (process.env.NATV_API_URL || 'https://revenda.pixbot.link').replace(/\/$/, '');
      const natvRes = await fetch(`${baseUrl}/reseller/me`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${reseller.natv_api_key.trim()}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      });
      if (natvRes.ok) {
        const natvData = await natvRes.json().catch(() => ({}));
        const rawCredits =
          natvData.credits ??
          natvData.data?.credits ??
          natvData.reseller?.credits ??
          natvData.balance;
        credits = parseNatvCredits(rawCredits, credits);
        await pool.query('UPDATE resellers SET natv_credits = $1 WHERE id = $2', [credits, userId]);
        checkAndAlertLowCredits(userId, credits).catch(() => {});
        natvCreditsCache.set(userId, { ts: Date.now(), credits, rateLimited: false });
      } else {
        const errText = await natvRes.text().catch(() => '');
        if (natvRes.status === 429) {
          natvCreditsCache.set(userId, { ts: Date.now(), credits, rateLimited: true });
          console.warn(`⚠️ [SYNC-CREDITS] NATV retornou 429 (cooldown 2 min ativado, usando saldo salvo: ${credits}).`);
        } else {
          console.error(`❌ [SYNC-CREDITS] NATV retornou ${natvRes.status}: ${errText.slice(0, 200)}`);
        }
      }
    }

    res.json({
      natv_credits: credits,
      credits,
      wallet_balance: reseller.wallet_balance,
      trial,
    });
  } catch (err) {
    console.error('❌ [SYNC-CREDITS] Erro:', err.message);
    res.status(500).json({ error: 'Erro ao sincronizar créditos' });
  }
});

// Integração Gestor Inove & Gestor Notifique
const INOVE_API_BASE = 'https://api.gestorinove.com.br/api';
const NOTIFIQUE_API_BASE = 'https://apiv1.notifique.net/v1';

function extractInoveWorkspaceId(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const match = value.match(/workspaces\/([^/?#]+)/i);
  return match ? match[1] : value.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

async function syncClientToInove(reseller, lead, months, screens) {
  const workspaceId = extractInoveWorkspaceId(reseller.gestor_webhook_url);
  const apiKey = String(reseller.gestor_token || '').trim();
  if (!workspaceId || !apiKey || !lead?.natv_username) return;

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  const expDate = new Date();
  expDate.setDate(expDate.getDate() + Number(months || 1) * 30);
  const expiresAt = expDate.toISOString();

  const rawDigits = String(lead.phone || '').replace(/@.*$/, '').replace(/\D/g, '');
  const fullPhone = rawDigits ? `+${rawDigits.startsWith('55') ? rawDigits : '55' + rawDigits}` : undefined;
  const externalId = String(lead.natv_username).trim();

  try {
    const findRes = await fetch(
      `${INOVE_API_BASE}/workspaces/${encodeURIComponent(workspaceId)}/clients/external/${encodeURIComponent(externalId)}`,
      { method: 'GET', headers }
    );

    let existingClientId = null;
    if (findRes.ok) {
      const foundJson = await findRes.json().catch(() => ({}));
      existingClientId = foundJson?.data?.id || null;
    }

    if (!existingClientId) {
      const searchTerms = [externalId, ...(rawDigits.length >= 8 ? [rawDigits.slice(-8)] : [])];
      for (const term of searchTerms) {
        const searchRes = await fetch(
          `${INOVE_API_BASE}/workspaces/${encodeURIComponent(workspaceId)}/clients?search=${encodeURIComponent(term)}&limit=20`,
          { method: 'GET', headers }
        ).catch(() => null);
        if (searchRes && searchRes.ok) {
          const searchJson = await searchRes.json().catch(() => ({}));
          const list = Array.isArray(searchJson) ? searchJson : searchJson?.data || searchJson?.clients || [];
          const match = list.find((c) => {
            const cUser = String(c.username || '').trim().toLowerCase();
            const cExt = String(c.externalId || '').trim().toLowerCase();
            const cPhone = String(c.fullPhone || c.phone || '').replace(/\D/g, '');
            return (
              cUser === externalId.toLowerCase() ||
              cExt === externalId.toLowerCase() ||
              (rawDigits.length >= 8 && cPhone.endsWith(rawDigits.slice(-8)))
            );
          });
          if (match?.id) {
            existingClientId = match.id;
            break;
          }
        }
      }
    }

    if (existingClientId) {
      await fetch(
        `${INOVE_API_BASE}/workspaces/${encodeURIComponent(workspaceId)}/clients/${encodeURIComponent(existingClientId)}`,
        {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            externalId,
            expiresAt,
            notes: `Renovado via José (${months}m / ${screens} tela(s))`,
          }),
        }
      );
      console.log(`✅ [INOVE] Cliente ${externalId} atualizado sem duplicidade (id: ${existingClientId})`);
      return;
    }

    const clientName = String(lead.name || externalId).trim();
    const createRes = await fetch(
      `${INOVE_API_BASE}/workspaces/${encodeURIComponent(workspaceId)}/clients`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: clientName.length >= 2 ? clientName : `Cliente ${externalId}`,
          username: externalId,
          ...(fullPhone ? { fullPhone } : {}),
          externalId,
          expiresAt,
          notes: `Ativado via José (${months}m / ${screens} tela(s))`,
          optInMessages: true,
          sendWelcomeMessage: true,
        }),
      }
    );

    if (createRes.ok) {
      console.log(`✅ [INOVE] Cliente ${externalId} criado no workspace ${workspaceId} (boas-vindas ativadas)`);
    } else {
      console.error('❌ [INOVE] Erro ao criar cliente:', createRes.status, await createRes.text());
    }
  } catch (err) {
    console.error('❌ [INOVE] Falha na sincronização:', err.message);
  }
}

async function syncClientToNotifique(reseller, lead, months, screens) {
  const apiKey = String(reseller.gestor_token || '').trim();
  if (!apiKey || !lead?.phone) return;

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  const whats = getCleanBrazilWhats(lead.phone);
  if (!whats) return;

  try {
    const found = await findNotifiqueClientByWhats(apiKey, whats);
    if (!found?.id) {
      console.log(`ℹ️ [NOTIFIQUE] Cliente ${whats} ainda não existe no Gestor Notifique.`);
      return;
    }

    const clientId = found.id;
    const syncRes = await fetch(
      `${NOTIFIQUE_API_BASE}/clientes/${encodeURIComponent(clientId)}/sincronizar`,
      { method: 'POST', headers }
    );

    if (syncRes.ok) {
      console.log(`✅ [NOTIFIQUE] Cliente #${clientId} (${whats}) sincronizado com o painel.`);
      return;
    }

    const expDate = new Date();
    expDate.setDate(expDate.getDate() + Number(months || 1) * 30);
    const vencimentoBr = new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
    }).format(expDate);

    await fetch(`${NOTIFIQUE_API_BASE}/clientes/${encodeURIComponent(clientId)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        editar_vencimento: true,
        editar_nota: true,
        informacoes: {
          vencimento: vencimentoBr,
          nota: `Ativado via José (${months}m / ${screens} tela(s))`,
        },
        sincronizar: true,
      }),
    });
    console.log(`✅ [NOTIFIQUE] Cliente #${clientId} atualizado via PATCH (${vencimentoBr})`);
  } catch (err) {
    console.error('❌ [NOTIFIQUE] Falha na sincronização:', err.message);
  }
}

async function syncClientToGestor(reseller, lead, months, screens) {
  if (reseller?.gestor_provider === 'inove') {
    await syncClientToInove(reseller, lead, months, screens);
  } else if (reseller?.gestor_provider === 'notifique') {
    await syncClientToNotifique(reseller, lead, months, screens);
  }
}

app.get('/api/reseller/gestor', auth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT gestor_provider, gestor_webhook_url, gestor_token FROM resellers WHERE id = $1',
      [req.user.id]
    );
    const row = r.rows[0] || {};
    res.json({
      provider: row.gestor_provider || 'native',
      webhook_url: row.gestor_webhook_url || '',
      token: row.gestor_token || '',
    });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar configuração do gestor' });
  }
});

app.post('/api/reseller/gestor', auth, async (req, res) => {
  const provider = String(req.body?.provider || 'native').trim().toLowerCase();
  let webhook_url = String(req.body?.webhook_url || '').trim();
  const token = String(req.body?.token || '').trim();

  if (provider === 'native') {
    try {
      await pool.query(
        `UPDATE resellers
         SET gestor_provider = 'native', gestor_webhook_url = NULL, gestor_token = NULL
         WHERE id = $1`,
        [req.user.id]
      );
      return res.json({ success: true, provider: 'native' });
    } catch {
      return res.status(500).json({ error: 'Erro ao ativar Gestor Nativo' });
    }
  }

  if (!['inove', 'notifique'].includes(provider)) {
    return res.status(400).json({ error: 'Provedor inválido' });
  }
  if (!token) {
    return res.status(400).json({ error: 'Informe o Token / API Key de integração.' });
  }

  try {
    let servidores = [];

    if (provider === 'inove') {
      if (!webhook_url) {
        return res.status(400).json({ error: 'Informe o Workspace ID do Gestor Inove.' });
      }
      const workspaceId = extractInoveWorkspaceId(webhook_url);
      const checkRes = await fetch(
        `${INOVE_API_BASE}/workspaces/${encodeURIComponent(workspaceId)}`,
        { method: 'GET', headers: { Authorization: `Bearer ${token}` } }
      );
      if (!checkRes.ok) {
        return res.status(400).json({
          error:
            'Gestor Inove recusou a conexão. Verifique o Workspace ID e os escopos (workspace:read, clients:read, clients:write).',
        });
      }
    }

    if (provider === 'notifique') {
      const checkRes = await fetch(`${NOTIFIQUE_API_BASE}/servidores`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!checkRes.ok) {
        return res.status(400).json({
          error: 'Chave da API Notifique inválida ou revogada. Confira sua chave no painel Notifique.',
        });
      }
      const data = await checkRes.json();
      servidores = Array.isArray(data?.servidores) ? data.servidores : [];
      if (!webhook_url && servidores[0]?.id) {
        webhook_url = String(servidores[0].id);
      }
    }

    await pool.query(
      `UPDATE resellers
       SET gestor_provider = $1, gestor_webhook_url = $2, gestor_token = $3
       WHERE id = $4`,
      [provider, webhook_url, token, req.user.id]
    );

    res.json({ success: true, provider, webhook_url, servidores });
  } catch {
    res.status(500).json({ error: 'Erro ao validar/salvar configuração do gestor' });
  }
});

app.post('/api/reseller/watch-hub', auth, async (req, res) => {
  try {
    await pool.query('UPDATE resellers SET watch_hub_code = $1 WHERE id = $2', [req.body.watch_hub_code, req.user.id]);
    res.json({ success: true, watch_hub_code: req.body.watch_hub_code });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar código do Watch Hub' });
  }
});

app.get('/api/reseller/hd-player-host', auth, async (req, res) => {
  try {
    const r = await pool.query('SELECT id, hd_player_host FROM resellers WHERE id = $1', [req.user.id]);
    const row = r.rows[0] || {};
    res.json({
      hd_player_host: row.hd_player_host || '',
      effective_host: getResellerHdPlayerHost(row),
      available_hosts: DEFAULT_HD_PLAYER_HOSTS,
    });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar domínio do HD Player' });
  }
});

app.post('/api/reseller/hd-player-host', auth, async (req, res) => {
  const raw = String(req.body?.hd_player_host || '').trim();
  const cleanHost = raw ? (/^https?:\/\//i.test(raw) ? raw : `http://${raw}`) : null;
  try {
    await pool.query('UPDATE resellers SET hd_player_host = $1 WHERE id = $2', [cleanHost, req.user.id]);
    res.json({
      success: true,
      hd_player_host: cleanHost || '',
      effective_host: getResellerHdPlayerHost({ id: req.user.id, hd_player_host: cleanHost }),
    });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar domínio do HD Player' });
  }
});

const MAXPLAYER_API_BASE = 'https://api.maxplayer.tv/v3/api/public';

function cleanMaxPlayerToken(raw) {
  return String(raw || '').trim().replace(/^Bearer\s+/i, '').trim();
}

app.post('/api/reseller/maxplayer', auth, async (req, res) => {
  const token = cleanMaxPlayerToken(req.body?.maxplayer_token);
  if (!token) {
    try {
      await pool.query('UPDATE resellers SET maxplayer_token = NULL WHERE id = $1', [req.user.id]);
      return res.json({ success: true, maxplayer_token: '' });
    } catch {
      return res.status(500).json({ error: 'Erro ao remover Token do MaxPlayer' });
    }
  }

  try {
    const checkRes = await fetch(`${MAXPLAYER_API_BASE}/domains`, {
      method: 'GET',
      headers: { 'Api-Token': token, 'Content-Type': 'application/json' },
    });

    if (!checkRes.ok) {
      return res.status(400).json({
        error: 'Token do MaxPlayer inválido ou recusado pela API. Cole apenas a Api-Token (sem "Bearer").',
      });
    }

    const domJson = await checkRes.json().catch(() => ({}));
    const domains = Array.isArray(domJson)
      ? domJson
      : Array.isArray(domJson?.data)
        ? domJson.data
        : Array.isArray(domJson?.domains)
          ? domJson.domains
          : [];

    if (!domains.length) {
      return res.status(400).json({
        error: 'Token válido, mas não há nenhum domínio cadastrado/aprovado na sua conta MaxPlayer.',
      });
    }

    await pool.query('UPDATE resellers SET maxplayer_token = $1 WHERE id = $2', [token, req.user.id]);
    res.json({ success: true, maxplayer_token: token, domains_count: domains.length });
  } catch (err) {
    console.error('❌ [VALIDAR MAXPLAYER]:', err.message);
    res.status(500).json({ error: 'Erro ao conectar na API do MaxPlayer' });
  }
});

async function syncUserToMaxPlayer(reseller, lead, natvUser) {
  const apiToken = cleanMaxPlayerToken(reseller?.maxplayer_token);
  if (!apiToken || !natvUser?.username || !natvUser?.password) {
    return { ok: false, error: 'Token MaxPlayer ou dados NATV ausentes.' };
  }

  const headers = {
    'Api-Token': apiToken,
    'Content-Type': 'application/json',
  };

  try {
    const domRes = await fetch(`${MAXPLAYER_API_BASE}/domains`, { method: 'GET', headers });
    if (!domRes.ok) {
      const errText = await domRes.text();
      console.error('❌ [MAXPLAYER] Erro ao listar domínios:', domRes.status, errText);
      return { ok: false, error: 'Falha ao consultar domínios no MaxPlayer.' };
    }

    const domJson = await domRes.json().catch(() => ({}));
    const domains = Array.isArray(domJson)
      ? domJson
      : Array.isArray(domJson?.data)
        ? domJson.data
        : Array.isArray(domJson?.domains)
          ? domJson.domains
          : [];
    if (!domains.length) {
      console.error('❌ [MAXPLAYER] Nenhum domínio retornado:', JSON.stringify(domJson).slice(0, 300));
      return { ok: false, error: 'Nenhum domínio aprovado encontrado na conta MaxPlayer.' };
    }

    const natvHost = String(natvUser.domain || '')
      .replace(/^https?:\/\//i, '')
      .replace(/[:/].*$/, '')
      .trim()
      .toLowerCase();

    const matchedDomain =
      domains.find((d) => String(d.domain || '').trim().toLowerCase() === natvHost) ||
      domains.find((d) => String(d.status || '').toLowerCase() === 'approved') ||
      domains[0];

    const domainId = String(matchedDomain.id);
    const username = String(natvUser.username).trim();
    const password = String(natvUser.password).trim();
    const fullname = String(lead?.name || username).trim();

    const createRes = await fetch(`${MAXPLAYER_API_BASE}/users`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        domain_id: domainId,
        iptv_user: username,
        iptv_pass: password,
        username,
        user_password: password,
        fullname,
      }),
    });

    if (createRes.ok) {
      const created = await createRes.json();
      console.log(`✅ [MAXPLAYER] Usuário ${username} criado (user_id: ${created.user_id})`);
      return { ok: true, user_id: created.user_id };
    }

    if (createRes.status === 409) {
      const searchRes = await fetch(`${MAXPLAYER_API_BASE}/users/search?limit=10`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ username }),
      });

      if (searchRes.ok) {
        const searchJson = await searchRes.json();
        const existing = (searchJson?.users || []).find(
          (u) => String(u.username || '').toLowerCase() === username.toLowerCase()
        );

        if (existing?.id) {
          await fetch(`${MAXPLAYER_API_BASE}/users/password`, {
            method: 'PUT',
            headers,
            body: JSON.stringify({ user_id: String(existing.id), password }),
          });
          await fetch(`${MAXPLAYER_API_BASE}/users/list`, {
            method: 'PUT',
            headers,
            body: JSON.stringify({
              user_id: String(existing.id),
              domain_id: domainId,
              iptv_username: username,
              iptv_password: password,
            }),
          });
          console.log(`✅ [MAXPLAYER] Usuário ${username} atualizado (user_id: ${existing.id})`);
          return { ok: true, user_id: existing.id, updated: true };
        }
      }
    }

    const errBody = await createRes.text();
    console.error('❌ [MAXPLAYER] Erro ao criar usuário:', createRes.status, errBody);
    return { ok: false, error: `MaxPlayer retornou erro ${createRes.status}` };
  } catch (err) {
    console.error('❌ [MAXPLAYER] Exceção:', err.message);
    return { ok: false, error: err.message };
  }
}

app.post('/api/reseller/mercadopago', auth, async (req, res) => {
  try {
    await pool.query('UPDATE resellers SET mp_access_token = $1 WHERE id = $2', [req.body.mp_access_token, req.user.id]);
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar Token do Mercado Pago' });
  }
});

app.post('/api/reseller/support-whatsapp', auth, async (req, res) => {
  const cleanPhone = String(req.body?.support_whatsapp || '').replace(/\D/g, '');
  try {
    await pool.query('UPDATE resellers SET support_whatsapp = $1 WHERE id = $2', [cleanPhone, req.user.id]);
    res.json({ success: true, support_whatsapp: cleanPhone });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar WhatsApp de suporte' });
  }
});

app.get('/api/reseller/apps', auth, async (req, res) => {
  try {
    const r = await pool.query('SELECT custom_apps, maxplayer_token FROM resellers WHERE id = $1', [req.user.id]);
    res.json({ apps: getResellerApps(r.rows[0], false) });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar aplicativos' });
  }
});

app.post('/api/reseller/apps', auth, async (req, res) => {
  const { apps } = req.body;
  if (!apps || typeof apps !== 'object') return res.status(400).json({ error: 'Configuração de apps inválida' });
  try {
    await pool.query('UPDATE resellers SET custom_apps = $1 WHERE id = $2', [JSON.stringify(apps), req.user.id]);
    res.json({ success: true, apps });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar aplicativos' });
  }
});

// Gerenciamento de Vídeos Tutoriais (.mp4) na pasta /videos da VPS
app.get('/api/apps/videos', auth, (req, res) => {
  try {
    const files = fs
      .readdirSync(VIDEOS_DIR)
      .filter((f) => f.toLowerCase().endsWith('.mp4'))
      .map((filename) => {
        const stat = fs.statSync(path.join(VIDEOS_DIR, filename));
        return {
          filename,
          url: `${BASE_URL}/videos/${filename}`,
          size_mb: Number((stat.size / (1024 * 1024)).toFixed(2)),
        };
      });
    res.json({ success: true, videos: files });
  } catch (err) {
    console.error('❌ [LISTAR VÍDEOS]:', err.message);
    res.status(500).json({ error: 'Erro ao listar vídeos na VPS.' });
  }
});

app.post('/api/apps/upload-video', auth, (req, res) => {
  const { app_slug, video_base64 } = req.body || {};
  if (!video_base64 || typeof video_base64 !== 'string') {
    return res.status(400).json({ error: 'Envie um vídeo .mp4 válido em base64.' });
  }

  try {
    const slug = String(app_slug || 'tutorial')
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, '');
    if (!slug) return res.status(400).json({ error: 'Informe o nome/slug do aplicativo (ex: hd-player).' });

    const cleanBase64 = video_base64.replace(/^data:video\/[a-zA-Z0-9.+-]+;base64,/, '').trim();
    const buffer = Buffer.from(cleanBase64, 'base64');

    if (buffer.length > 16 * 1024 * 1024) {
      return res.status(400).json({ error: 'Vídeo muito pesado (máx. 16 MB para envio nativo no WhatsApp).' });
    }

    const fileName = `${slug}.mp4`;
    fs.writeFileSync(path.join(VIDEOS_DIR, fileName), buffer);

    res.json({
      success: true,
      filename: fileName,
      url: `${BASE_URL}/videos/${fileName}`,
      size_mb: Number((buffer.length / (1024 * 1024)).toFixed(2)),
    });
  } catch (err) {
    console.error('❌ [UPLOAD VÍDEO]:', err.message);
    res.status(500).json({ error: 'Erro ao salvar vídeo no servidor.' });
  }
});

app.delete('/api/apps/videos/:filename', auth, (req, res) => {
  try {
    const safeName = path.basename(String(req.params.filename || ''));
    const filePath = path.join(VIDEOS_DIR, safeName);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Erro ao remover vídeo.' });
  }
});

// Personalizações (Nome do Assistente + Voz do Áudio + Preços Personalizados + Preços Promocionais)
app.get('/api/reseller/customizations', auth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT bot_name, custom_prices, promo_prices, promo_active, followup_settings FROM resellers WHERE id = $1',
      [req.user.id]
    );
    const row = r.rows[0] || {};
    res.json({
      bot_name: row.bot_name || 'José',
      prices: getResellerPrices(row),
      promo_active: Boolean(row.promo_active),
      promo_prices: getResellerPromoPrices(row),
      followup_settings: getResellerFollowupSettings(row),
    });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar personalizações' });
  }
});

app.post('/api/reseller/customizations', auth, async (req, res) => {
  const botName = String(req.body?.bot_name || 'José').trim() || 'José';
  const prices = req.body?.prices;
  const promoActive = Boolean(req.body?.promo_active);
  const promoPrices = req.body?.promo_prices && typeof req.body.promo_prices === 'object' ? req.body.promo_prices : {};
  const requestedVoice = req.body?.audio_voice;

  if (!prices || typeof prices !== 'object') {
    return res.status(400).json({ error: 'Tabela de preços inválida' });
  }
  try {
    const cur = await pool.query('SELECT followup_settings FROM resellers WHERE id = $1', [req.user.id]);
    const currentFollowup = getResellerFollowupSettings(cur.rows[0]);
    const nextFollowup = {
      ...currentFollowup,
      audio_voice: requestedVoice === 'female' ? 'female' : requestedVoice === 'male' ? 'male' : currentFollowup.audio_voice,
    };

    await pool.query(
      'UPDATE resellers SET bot_name = $1, custom_prices = $2, promo_active = $3, promo_prices = $4, followup_settings = $5 WHERE id = $6',
      [botName, JSON.stringify(prices), promoActive, JSON.stringify(promoPrices), JSON.stringify(nextFollowup), req.user.id]
    );
    res.json({
      success: true,
      bot_name: botName,
      prices,
      promo_active: promoActive,
      promo_prices: promoPrices,
      followup_settings: nextFollowup,
    });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar personalizações' });
  }
});

// Configurações de Público e Voz do Follow-up Automático
app.get('/api/reseller/followup-settings', auth, async (req, res) => {
  try {
    const r = await pool.query('SELECT followup_settings FROM resellers WHERE id = $1', [req.user.id]);
    res.json({ settings: getResellerFollowupSettings(r.rows[0]) });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar configurações de follow-up' });
  }
});

app.post('/api/reseller/followup-settings', auth, async (req, res) => {
  const raw = req.body?.settings || req.body || {};
  try {
    const cur = await pool.query('SELECT followup_settings FROM resellers WHERE id = $1', [req.user.id]);
    const prev = getResellerFollowupSettings(cur.rows[0]);
    const settings = getResellerFollowupSettings({ followup_settings: { ...prev, ...raw } });

    await pool.query('UPDATE resellers SET followup_settings = $1 WHERE id = $2', [
      JSON.stringify(settings),
      req.user.id,
    ]);
    res.json({ success: true, settings });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar configurações de follow-up' });
  }
});

// Gerenciamento de Áudios de Remarketing (Quem já testou / Quem não testou)
app.get('/api/followup/audios', auth, async (req, res) => {
  try {
    const r = await pool.query('SELECT followup_settings FROM resellers WHERE id = $1', [req.user.id]);
    const voice = getResellerFollowupSettings(r.rows[0]).audio_voice;
    const testedFile = resolveRemarketingAudio(req.user.id, true, voice);
    const notTestedFile = resolveRemarketingAudio(req.user.id, false, voice);
    res.json({
      voice,
      tested: testedFile ? { filename: testedFile, url: `${BASE_URL}/audios/${testedFile}` } : null,
      not_tested: notTestedFile ? { filename: notTestedFile, url: `${BASE_URL}/audios/${notTestedFile}` } : null,
    });
  } catch {
    res.status(500).json({ error: 'Erro ao listar áudios de remarketing.' });
  }
});

app.post('/api/followup/audios', auth, (req, res) => {
  const { type, audio_base64, ext } = req.body || {};
  if (!['tested', 'not_tested'].includes(type)) {
    return res.status(400).json({ error: 'Tipo inválido. Use "tested" ou "not_tested".' });
  }
  if (!audio_base64 || typeof audio_base64 !== 'string') {
    return res.status(400).json({ error: 'Envie um áudio válido em base64.' });
  }
  try {
    const allowedExts = ['mp3', 'ogg', 'webm', 'm4a'];
    const rawExt = String(ext || 'mp3').toLowerCase().replace(/[^a-z0-9]/g, '');
    const cleanExt = allowedExts.includes(rawExt) ? rawExt : 'mp3';
    const cleanBase64 = audio_base64.replace(/^data:audio\/[^;]+;base64,/, '').trim();
    const buffer = Buffer.from(cleanBase64, 'base64');
    if (buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Áudio muito pesado (máx. 5 MB).' });
    }
    const kind = type === 'tested' ? 'testou' : 'nao_testou';
    for (const oldExt of allowedExts) {
      const oldPath = path.join(AUDIOS_DIR, `remarketing_${req.user.id}_${kind}.${oldExt}`);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    }
    const fileName = `remarketing_${req.user.id}_${kind}.${cleanExt}`;
    fs.writeFileSync(path.join(AUDIOS_DIR, fileName), buffer);
    res.json({ success: true, type, filename: fileName, url: `${BASE_URL}/audios/${fileName}` });
  } catch (err) {
    console.error('❌ [UPLOAD ÁUDIO REMARKETING]:', err.message);
    res.status(500).json({ error: 'Erro ao salvar áudio de remarketing.' });
  }
});

app.delete('/api/followup/audios/:type', auth, (req, res) => {
  const type = String(req.params.type || '');
  if (!['tested', 'not_tested'].includes(type)) {
    return res.status(400).json({ error: 'Tipo inválido.' });
  }
  const kind = type === 'tested' ? 'testou' : 'nao_testou';
  try {
    for (const ext of ['mp3', 'ogg', 'webm', 'm4a']) {
      const filePath = path.join(AUDIOS_DIR, `remarketing_${req.user.id}_${kind}.${ext}`);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Erro ao remover áudio.' });
  }
});

// Disparo manual de recuperação (até 40 contatos, pausa 45s-90s, com filtro de público)
const recoveryRunning = new Set();

app.post('/api/followup/recovery', auth, async (req, res) => {
  const resellerId = req.user.id;
  if (recoveryRunning.has(resellerId)) {
    return res.status(429).json({
      error: 'Já existe uma tentativa de recuperação em andamento. Aguarde concluir antes de iniciar outra.',
    });
  }

  const customMessage = String(req.body?.message || '').trim();
  const rawAudience = String(req.body?.audience || 'all_non_active').trim();
  const validAudiences = ['all_non_active', 'tested_only', 'not_tested_only', 'app_only'];
  const audience = validAudiences.includes(rawAudience) ? rawAudience : 'all_non_active';

  try {
    const [resellerRes, instRes] = await Promise.all([
      pool.query('SELECT * FROM resellers WHERE id = $1', [resellerId]),
      pool.query(
        `SELECT instance_name FROM whatsapp_instances
         WHERE reseller_id = $1 AND COALESCE(bot_type, 'sales') = 'sales'
         ORDER BY updated_at DESC LIMIT 1`,
        [resellerId]
      ),
    ]);

    const reseller = resellerRes.rows[0];
    if (!reseller) return res.status(404).json({ error: 'Revendedor não encontrado.' });
    if (!canUseBot(reseller)) {
      return res.status(400).json({ error: 'Saldo insuficiente na Carteira José para iniciar disparos.' });
    }

    const instanceName = instRes.rows[0]?.instance_name || `jose_${String(resellerId).slice(0, 8)}`;

    let audienceFilterSql = '';
    if (audience === 'tested_only') {
      audienceFilterSql = `AND UPPER(COALESCE(stage, '')) = 'TESTE'`;
    } else if (audience === 'not_tested_only') {
      audienceFilterSql = `AND UPPER(COALESCE(stage, '')) <> 'TESTE'`;
    } else if (audience === 'app_only') {
      audienceFilterSql = `AND UPPER(COALESCE(stage, '')) <> 'TESTE' AND COALESCE(TRIM(chosen_app), '') <> ''`;
    }

    const leadsRes = await pool.query(
      `SELECT id, phone, name, stage, chosen_app
       FROM leads
       WHERE reseller_id = $1
         AND COALESCE(archived, false) = false
         AND COALESCE(instance_name, '') NOT LIKE 'jose_sup_%'
         AND COALESCE(UPPER(stage), '') <> 'ATIVO'
         AND COALESCE(needs_human, false) = false
         AND COALESCE(thinking_after_test, false) = false
         AND COALESCE(last_client_message_at, created_at) >= NOW() - INTERVAL '12 hours'
         AND phone IS NOT NULL
         ${audienceFilterSql}
       ORDER BY COALESCE(last_client_message_at, last_interaction, created_at) DESC
       LIMIT 40`,
      [resellerId]
    );

    const targets = leadsRes.rows;
    if (!targets.length) {
      return res.json({
        success: true,
        total: 0,
        message: 'Nenhum contato encontrado nesse público para recuperação.',
      });
    }

    const audienceLabels = {
      all_non_active: 'todos que não assinaram',
      tested_only: 'quem já fez teste',
      not_tested_only: 'quem ainda não testou',
      app_only: 'quem escolheu app sem testar',
    };

    const mensalEffective = getEffectivePlanPrice(reseller, 1, 1);
    const mensalNormal = getResellerPrices(reseller)[1][1];
    const precoTexto =
      reseller.promo_active && mensalEffective && mensalEffective !== mensalNormal
        ? `R$ ${formatBRL(mensalEffective)} (promoção, de R$ ${formatBRL(mensalNormal)})`
        : `R$ ${formatBRL(mensalNormal)}`;

    const testedTemplates = [
      `Oi! Vi que você chegou a testar nossos canais por aqui 😊 Quer aproveitar e ativar o plano mensal por ${precoTexto} hoje? Libero em 1 minutinho!`,
      `Opa! Tudo bem? Seu acesso do teste ainda está pronto por aqui. Se quiser liberar o mensal por ${precoTexto} pra assistir sem travar, é só me responder aqui 📺`,
      `Passando pra ver o que achou da qualidade do teste! Se quiser ativar o plano mensal (${precoTexto}), já gero o Pix e libero na hora pra você 😉`,
    ];

    const notTestedTemplates = [
      `Opa! Tudo bem? Vi que você chamou por aqui mas não chegou a fazer o teste grátis de 1 hora 📺 Quer testar agora sem compromisso?`,
      `Oi! Ainda está disponível o seu teste grátis de 1 hora por aqui 😉 Me diz qual a marca da sua TV ou aparelho que te ajudo a colocar rapidinho!`,
      `Passando só pra lembrar que você pode experimentar nossos canais, filmes e séries por 1 hora grátis antes de assinar (planos a partir de ${precoTexto}). Bora testar?`,
    ];

    const followupCfg = getResellerFollowupSettings(reseller);
    recoveryRunning.add(resellerId);

    (async () => {
      let sent = 0;
      try {
        for (let i = 0; i < targets.length; i++) {
          const lead = targets[i];
          const isTested = String(lead.stage || '').toUpperCase() === 'TESTE';
          const poolMsgs = isTested ? testedTemplates : notTestedTemplates;
          const textToSend = customMessage || poolMsgs[i % poolMsgs.length];

          const shouldTryAudio = !customMessage && i % 2 === 0;
          const audioFile = shouldTryAudio
            ? resolveRemarketingAudio(resellerId, isTested, followupCfg.audio_voice)
            : '';
          let sentAsAudio = false;
          let ok = false;
          if (audioFile) {
            sentAsAudio = await sendWhatsAppAudio(instanceName, lead.phone, audioFile);
            ok = sentAsAudio;
          }
          if (!sentAsAudio) {
            const result = await sendWhatsAppText(instanceName, lead.phone, textToSend);
            ok = Boolean(result.ok);
          }
          if (ok) {
            sent++;
            const savedText = sentAsAudio
              ? `[Áudio de remarketing enviado: ${isTested ? 'Já fez teste' : 'Não fez teste'}]`
              : textToSend;
            await pool.query(
              `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
              [lead.id, savedText]
            );
            await pool.query(
              `UPDATE leads SET last_message = $1, last_interaction = now(), last_followup_at = now() WHERE id = $2`,
              [savedText, lead.id]
            );
          }

          if (i < targets.length - 1) {
            const delayMs = 45000 + Math.floor(Math.random() * 45000);
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
        console.log(`📣 [RECUPERAÇÃO CONCLUÍDA] Revendedor ${String(resellerId).slice(0, 8)} (${audience}) -> ${sent}/${targets.length} enviados.`);
      } catch (err) {
        console.error('❌ [ERRO RECUPERAÇÃO BG]:', err.message);
      } finally {
        recoveryRunning.delete(resellerId);
      }
    })();

    res.json({
      success: true,
      total: targets.length,
      audience,
      message: `Recuperação iniciada para ${targets.length} contato(s) (${audienceLabels[audience]}). Pausa automática de 45s a 90s entre envios.`,
    });
  } catch (err) {
    recoveryRunning.delete(resellerId);
    console.error('❌ [ERRO /api/followup/recovery]:', err.message);
    res.status(500).json({ error: 'Erro interno ao iniciar tentativa de recuperação.' });
  }
});

// ==========================================
// 3. CONECTAR WHATSAPP
// ==========================================
app.post('/api/whatsapp/connect', auth, async (req, res) => {
  const botType = req.body?.type === 'support' ? 'support' : 'sales';
  const instanceName =
    botType === 'support'
      ? `jose_sup_${req.user.id.slice(0, 8)}`
      : `jose_${req.user.id.slice(0, 8)}`;

  const webhookConfig = {
    enabled: true,
    url: `${BASE_URL}/api/webhooks/evolution`,
    byEvents: false,
    base64: true,
    events: ['MESSAGES_UPSERT', 'MESSAGES_EDITED', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE'],
  };

  try {
    await fetch(`${EVOLUTION_URL}/instance/create`, {
      method: 'POST',
      headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instanceName,
        qrcode: true,
        integration: 'WHATSAPP-BAILEYS',
        webhook: webhookConfig,
      }),
    });

    await fetch(`${EVOLUTION_URL}/webhook/set/${instanceName}`, {
      method: 'POST',
      headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhook: webhookConfig }),
    });

    const qrRes = await fetch(`${EVOLUTION_URL}/instance/connect/${instanceName}`, {
      method: 'GET',
      headers: { apikey: EVOLUTION_KEY },
    });
    const qrData = await qrRes.json();
    const qrBase64 = qrData.base64 || qrData.qrcode?.base64 || null;

    await pool.query(
      `INSERT INTO whatsapp_instances (reseller_id, instance_name, status, qr_code_base64, bot_type)
       VALUES ($1, $2, 'qr_pending', $3, $4)
       ON CONFLICT (instance_name)
       DO UPDATE SET status = 'qr_pending', qr_code_base64 = $3, bot_type = $4, updated_at = now()`,
      [req.user.id, instanceName, qrBase64, botType]
    );

    res.json({ instanceName, bot_type: botType, qr_code_base64: qrBase64 });
  } catch {
    res.status(500).json({ error: 'Erro ao gerar QR Code na Evolution API' });
  }
});

app.get('/api/whatsapp/status', auth, async (req, res) => {
  const salesInstance = `jose_${req.user.id.slice(0, 8)}`;
  const supportInstance = `jose_sup_${req.user.id.slice(0, 8)}`;

  async function checkState(instanceName) {
    try {
      const r = await fetch(`${EVOLUTION_URL}/instance/connectionState/${instanceName}`, {
        method: 'GET',
        headers: { apikey: EVOLUTION_KEY },
      });
      if (!r.ok) return 'close';
      const data = await r.json();
      return data?.instance?.state || data?.state || 'close';
    } catch {
      return 'close';
    }
  }

  const [salesState, supportState] = await Promise.all([
    checkState(salesInstance),
    checkState(supportInstance),
  ]);

  if (salesState === 'open' || supportState === 'open') {
    await activateTrialOnFirstConnect(req.user.id);
  }

  res.json({ sales: salesState === 'open', support: supportState === 'open' });
});

// ==========================================
// 4. RECARGA DA CARTEIRA DO JOSÉ (BLINDADA CONTRA DUPLICIDADE DE SALDO)
// ==========================================
const inFlightWalletPayments = new Set();

app.post('/api/wallet/recharge', auth, async (req, res) => {
  const { amount } = req.body;
  if (!amount || amount < 5) return res.status(400).json({ error: 'Valor mínimo de recarga é R$ 5,00' });
  if (!MP_ACCESS_TOKEN) return res.status(500).json({ error: 'MERCADO_PAGO_ACCESS_TOKEN não configurado.' });

  try {
    const payerEmail = req.user.email?.endsWith('.jose')
      ? req.user.email.replace(/\.jose$/, '.com')
      : (req.user.email || 'cliente@josebot.com');

    const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `${req.user.id}-${Date.now()}`,
      },
      body: JSON.stringify({
        transaction_amount: Number(amount),
        description: `Recarga Carteira José - ${payerEmail}`,
        payment_method_id: 'pix',
        payer: { email: payerEmail },
        external_reference: req.user.id,
        notification_url: `${BASE_URL}/api/webhooks/mercadopago`,
      }),
    });

    const payment = await mpRes.json();
    if (!mpRes.ok) {
      return res.status(400).json({
        error: payment.message || payment.cause?.[0]?.description || 'Mercado Pago recusou a criação do Pix.',
      });
    }

    const pixData = payment.point_of_interaction?.transaction_data;
    res.json({
      payment_id: payment.id,
      pix_copia_e_cola: pixData?.qr_code,
      qr_code_base64: pixData?.qr_code_base64,
    });
  } catch {
    res.status(500).json({ error: 'Erro ao gerar cobrança Pix' });
  }
});

async function processWalletRecharge(paymentId) {
  const cleanId = String(paymentId || '').replace(/\D/g, '');
  if (!cleanId) return { ok: false, status: 'invalid_id' };

  if (inFlightWalletPayments.has(cleanId)) {
    console.log(`🛡️ [TRAVA MEMÓRIA CARTEIRA] Recarga Pix #${cleanId} já em processamento.`);
    return { ok: true, status: 'in_flight' };
  }
  inFlightWalletPayments.add(cleanId);

  try {
    const already = await pool.query(
      'SELECT 1 FROM processed_payments WHERE payment_id = $1',
      [`wallet_${cleanId}`]
    );
    if (already.rows.length > 0) {
      return { ok: true, status: 'already_processed' };
    }

    const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${cleanId}`, {
      headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` },
    });
    const payment = await mpRes.json().catch(() => ({}));

    if (!mpRes.ok) {
      console.error('❌ [WEBHOOK MP CARTEIRA] Erro ao consultar MP:', mpRes.status, payment);
      return { ok: false, status: 'mp_error', detail: payment.message };
    }

    if (payment.status === 'approved' && payment.external_reference) {
      const resellerId = payment.external_reference;
      const amount = Number(payment.transaction_amount);

      // Trava atômica no banco: SÓ credita se esta execução for a que inseriu o registro
      const lockRes = await pool.query(
        'INSERT INTO processed_payments (payment_id, reseller_id) VALUES ($1, $2) ON CONFLICT (payment_id) DO NOTHING RETURNING payment_id',
        [`wallet_${cleanId}`, resellerId]
      );
      if (lockRes.rows.length === 0) {
        console.log(`🛡️ [TRAVA BANCO CARTEIRA] Recarga Pix #${cleanId} já foi creditada anteriormente.`);
        return { ok: true, status: 'already_processed' };
      }

      await pool.query(
        'UPDATE resellers SET wallet_balance = COALESCE(wallet_balance, 0) + $1 WHERE id = $2',
        [amount, resellerId]
      );
      await pool.query(
        `INSERT INTO wallet_transactions (reseller_id, type, category, amount, description)
         VALUES ($1, 'recharge', 'pix_recharge', $2, $3)`,
        [resellerId, amount, `Recarga Pix #${cleanId}`]
      );

      console.log(`✅ [CARTEIRA CREDITADA] Revendedor ${resellerId} +R$ ${amount.toFixed(2)} (Pix #${cleanId})`);
      return { ok: true, status: 'credited', amount, resellerId };
    }

    return { ok: false, status: payment.status || 'not_approved' };
  } finally {
    inFlightWalletPayments.delete(cleanId);
  }
}

app.post('/api/webhooks/mercadopago', async (req, res) => {
  res.sendStatus(200);
  const paymentId =
    req.body?.data?.id ||
    req.query?.['data.id'] ||
    req.query?.id ||
    req.body?.id;

  if (!paymentId) return;

  try {
    await processWalletRecharge(paymentId);
  } catch (err) {
    console.error('❌ [ERRO WEBHOOK CARTEIRA]:', err.message);
  }
});

app.post('/api/wallet/confirm/:paymentId', auth, async (req, res) => {
  try {
    const result = await processWalletRecharge(req.params.paymentId);
    res.json(result);
  } catch (err) {
    console.error('❌ [ERRO CONFIRM CARTEIRA]:', err.message);
    res.status(500).json({ error: 'Erro ao verificar pagamento no Mercado Pago' });
  }
});

// Extrato da Carteira: quanto colocou, quanto gastou (José + infra) e movimentações
app.get('/api/wallet/summary', auth, async (req, res) => {
  try {
    const rawPeriod = String(req.query.period || '30d').toLowerCase().trim();
    const todayBrStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    const startOfTodayBr = new Date(`${todayBrStr}T00:00:00-03:00`);
    const DAY_MS = 24 * 60 * 60 * 1000;

    let startDate = new Date(startOfTodayBr.getTime() - 29 * DAY_MS);
    const endDate = new Date(startOfTodayBr.getTime() + DAY_MS);

    if (rawPeriod === 'today' || rawPeriod === 'hoje') {
      startDate = startOfTodayBr;
    } else if (rawPeriod === '7d' || rawPeriod === 'week') {
      startDate = new Date(startOfTodayBr.getTime() - 6 * DAY_MS);
    } else if (rawPeriod === 'all' || rawPeriod === 'total') {
      startDate = new Date('2020-01-01T00:00:00-03:00');
    }

    const [resellerRes, periodRes, allTimeRes, txRes] = await Promise.all([
      pool.query(
        'SELECT wallet_balance, natv_api_key, trial_started_at, trial_expires_at, trial_used FROM resellers WHERE id = $1',
        [req.user.id]
      ),
      pool.query(
        `SELECT
           COALESCE(SUM(CASE WHEN type = 'recharge' THEN amount ELSE 0 END), 0)::numeric(12,2) AS recharged,
           COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE 0 END), 0)::numeric(12,2) AS spent_total,
           COALESCE(SUM(CASE WHEN type = 'debit' AND category = 'reply' THEN amount ELSE 0 END), 0)::numeric(12,2) AS spent_replies,
           COALESCE(SUM(CASE WHEN type = 'debit' AND category = 'test_created' THEN amount ELSE 0 END), 0)::numeric(12,2) AS spent_tests,
           COALESCE(SUM(CASE WHEN type = 'debit' AND category = 'activation' THEN amount ELSE 0 END), 0)::numeric(12,2) AS spent_activations,
           COUNT(*) FILTER (WHERE type = 'recharge')::int AS recharges_count,
           COUNT(*) FILTER (WHERE type = 'debit' AND category = 'reply')::int AS replies_count,
           COUNT(*) FILTER (WHERE type = 'debit' AND category = 'test_created')::int AS tests_count,
           COUNT(*) FILTER (WHERE type = 'debit' AND category = 'activation')::int AS activations_count
         FROM wallet_transactions
         WHERE reseller_id = $1
           AND created_at >= $2
           AND created_at < $3`,
        [req.user.id, startDate, endDate]
      ),
      pool.query(
        `SELECT
           COALESCE(SUM(CASE WHEN type = 'recharge' THEN amount ELSE 0 END), 0)::numeric(12,2) AS total_recharged,
           COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE 0 END), 0)::numeric(12,2) AS total_spent
         FROM wallet_transactions
         WHERE reseller_id = $1`,
        [req.user.id]
      ),
      pool.query(
        `SELECT id, type, category, amount, description, created_at
         FROM wallet_transactions
         WHERE reseller_id = $1
           AND created_at >= $2
           AND created_at < $3
         ORDER BY created_at DESC
         LIMIT 50`,
        [req.user.id, startDate, endDate]
      ),
    ]);

    const reseller = resellerRes.rows[0] || {};
    const p = periodRes.rows[0] || {};
    const a = allTimeRes.rows[0] || {};

    res.json({
      period: rawPeriod,
      wallet_balance: Number(reseller.wallet_balance || 0),
      is_vip: isVipReseller(reseller),
      trial: getTrialStatus(reseller),
      all_time: {
        total_recharged: Number(a.total_recharged || 0),
        total_spent: Number(a.total_spent || 0),
      },
      summary: {
        recharged: Number(p.recharged || 0),
        spent_total: Number(p.spent_total || 0),
        spent_replies: Number(p.spent_replies || 0),
        spent_tests: Number(p.spent_tests || 0),
        spent_activations: Number(p.spent_activations || 0),
        recharges_count: Number(p.recharges_count || 0),
        replies_count: Number(p.replies_count || 0),
        tests_count: Number(p.tests_count || 0),
        activations_count: Number(p.activations_count || 0),
      },
      transactions: txRes.rows.map((tx) => ({
        ...tx,
        amount: Number(tx.amount || 0),
      })),
    });
  } catch (err) {
    console.error('❌ [GET /api/wallet/summary]:', err.message);
    res.status(500).json({ error: 'Erro ao carregar extrato da carteira.' });
  }
});

// ==========================================
// 4.5 INTEGRAÇÃO NATIVA NOTIFIQUE (OPÇÃO B: TESTE + RENOVAÇÃO 1 CRÉDITO POR TELA)
// ==========================================
function isNotifiqueReseller(reseller) {
  return (
    String(reseller?.gestor_provider || '').trim().toLowerCase() === 'notifique' &&
    Boolean(String(reseller?.gestor_token || '').trim())
  );
}

function getCleanBrazilWhats(phone) {
  if (!phone || String(phone).endsWith('@lid')) return '';
  const digits = String(phone).replace(/@.*$/, '').replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 13) return '';
  return digits.length <= 11 ? `55${digits}` : digits;
}

async function resolveNotifiqueServerId(reseller) {
  const configured = Number(String(reseller?.gestor_webhook_url || '').replace(/\D/g, ''));
  if (configured > 0) return configured;

  try {
    const res = await fetch(`${NOTIFIQUE_API_BASE}/servidores`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${reseller.gestor_token.trim()}` },
    });
    const data = await res.json().catch(() => ({}));
    return Number(data?.servidores?.[0]?.id || 0);
  } catch (err) {
    console.warn('⚠️ [NOTIFIQUE] Erro ao buscar /servidores:', err.message);
    return 0;
  }
}

async function findNotifiqueClientByWhats(token, whats) {
  const candidates = [whats];
  if (whats.startsWith('55') && whats.length === 13 && whats[4] === '9') {
    candidates.push(whats.slice(0, 4) + whats.slice(5));
  } else if (whats.startsWith('55') && whats.length === 12) {
    candidates.push(whats.slice(0, 4) + '9' + whats.slice(4));
  }

  for (const num of candidates) {
    try {
      const res = await fetch(
        `${NOTIFIQUE_API_BASE}/clientes?whats=${encodeURIComponent(num)}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      if (!res.ok) continue;
      const data = await res.json().catch(() => ({}));
      if (data && data.cliente !== false) {
        const c = typeof data.cliente === 'object' && data.cliente !== null ? data.cliente : data;
        const id = Number(c.id || c.id_banco || c.idBanco || data.id || data.id_banco || data.idBanco || 0);
        if (id > 0) return { id, raw: c };
      }
    } catch {}
  }
  return null;
}

async function createTestViaNotifique(reseller, lead) {
  if (!isNotifiqueReseller(reseller)) return { ok: false, skipped: true };

  const whats = getCleanBrazilWhats(lead?.phone);
  if (!whats) return { ok: false, error: 'Número do lead incompatível com formato DDI+DDD+número.' };

  const serverId = await resolveNotifiqueServerId(reseller);
  if (!serverId) return { ok: false, error: 'ID do servidor Notifique não encontrado.' };

  const token = reseller.gestor_token.trim();

  try {
    const res = await fetch(`${NOTIFIQUE_API_BASE}/clientes/teste`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        whatsCliente: whats,
        nomeCliente: String(lead?.name || 'Cliente').trim().slice(0, 80),
        idServidor: serverId,
        valorPadrao: true,
        datasPadrao: true,
      }),
    });
    const data = await res.json().catch(() => ({}));
    console.log(`🧪 [NOTIFIQUE TESTE] Status ${res.status} | Resp:`, JSON.stringify(data).slice(0, 350));

    if (!res.ok) {
      return { ok: false, error: data?.message || data?.erro || `Status ${res.status}` };
    }

    const obj = typeof data?.cliente === 'object' && data.cliente !== null ? data.cliente : data;
    let clientId = Number(obj?.id || obj?.id_banco || obj?.idBanco || data?.id || data?.id_banco || data?.idBanco || 0);
    let username = String(
      obj?.login || obj?.usuario || obj?.username || data?.login || data?.usuario || data?.username || ''
    ).trim();
    let password = String(obj?.senha || obj?.password || data?.senha || data?.password || '').trim();
    let domain = String(obj?.dominio || obj?.dns || obj?.host || obj?.url || data?.dominio || data?.dns || '').trim();

    if (!username || !password) {
      await new Promise((r) => setTimeout(r, 1500));
      const found = await findNotifiqueClientByWhats(token, whats);
      if (found?.raw) {
        clientId = clientId || found.id;
        username = username || String(found.raw.login || found.raw.usuario || found.raw.username || '').trim();
        password = password || String(found.raw.senha || found.raw.password || '').trim();
        domain = domain || String(found.raw.dominio || found.raw.dns || found.raw.host || '').trim();
      }
    }

    if (clientId > 0 && isValidEmail(lead?.email)) {
      fetch(`${NOTIFIQUE_API_BASE}/clientes/${clientId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          editar_email: true,
          informacoes: { email: lead.email },
          sincronizar: false,
        }),
      }).catch(() => {});
    }

    if (!username) {
      return { ok: false, error: 'Notifique não retornou o login criado.' };
    }

    return { ok: true, clientId, username, password, domain };
  } catch (err) {
    console.error('❌ [NOTIFIQUE TESTE] Exceção:', err.message);
    return { ok: false, error: err.message };
  }
}

async function findNotifiqueClientByUsername(token, username) {
  const cleanUser = String(username || '').trim().toLowerCase();
  if (!cleanUser) return null;

  const urlsToTry = [
    `${NOTIFIQUE_API_BASE}/clientes?search=${encodeURIComponent(cleanUser)}`,
    `${NOTIFIQUE_API_BASE}/clientes`,
  ];

  for (const url of urlsToTry) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) continue;

      const data = await res.json().catch(() => ({}));
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.clientes)
          ? data.clientes
          : Array.isArray(data?.data)
            ? data.data
            : data?.cliente && typeof data.cliente === 'object'
              ? [data.cliente]
              : [];

      for (const c of list) {
        if (!c || typeof c !== 'object') continue;
        const login = String(c.login || c.usuario || c.username || '').trim().toLowerCase();
        const id = Number(c.id || c.id_banco || c.idBanco || 0);
        if (id > 0 && login === cleanUser) {
          return { id, raw: c };
        }
      }
    } catch {}
  }

  return null;
}

async function activateViaNotifique(reseller, lead, months, screens, valorPago) {
  if (!isNotifiqueReseller(reseller)) return { ok: false, skipped: true };

  const targetUsername = String(lead?.natv_username || '').trim();
  const whats = getCleanBrazilWhats(lead?.phone);
  if (!targetUsername && !whats) {
    return { ok: false, error: 'Sem usuário NATV nem número válido para buscar no Notifique.' };
  }

  const token = reseller.gestor_token.trim();

  try {
    let found = null;

    // 1. Prioriza o login/usuário exato gerado para o lead
    if (targetUsername) {
      found = await findNotifiqueClientByUsername(token, targetUsername);
    }

    // 2. Só usa o WhatsApp como fallback caso não encontre pelo usuário
    if (!found && whats) {
      found = await findNotifiqueClientByWhats(token, whats);
    }

    if (!found?.id) {
      console.warn(
        `⚠️ [NOTIFIQUE RENOVAR] Cliente não encontrado no Notifique (user: ${targetUsername || '-'} | whats: ${whats || '-'}).`
      );
      return { ok: false, not_found: true, error: 'Cliente não encontrado no Notifique.' };
    }

    const validMonths = [1, 2, 3, 6, 12].includes(Number(months)) ? Number(months) : 1;
    const targetScreens = Number(screens) > 0 ? Number(screens) : 1;
    const payload = {
      meses: validMonths,
      valor_pago: Number(valorPago || 0),
      telas: targetScreens,
    };

    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await fetch(`${NOTIFIQUE_API_BASE}/clientes/${found.id}/renovar`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      console.log(
        `✅ [NOTIFIQUE RENOVAR TENTATIVA ${attempt}] Cliente #${found.id} (${targetUsername || whats} | ${validMonths}m / ${targetScreens} tela(s)) | Status ${res.status} | Resp:`,
        JSON.stringify(data).slice(0, 300)
      );

      if (res.ok) {
        return { ok: true, clientId: found.id, data };
      }
      if (attempt < 2 && (res.status === 502 || res.status === 504)) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      return { ok: false, error: data?.message || data?.erro || `Status ${res.status}` };
    }
    return { ok: false, error: 'Falha ao renovar no Notifique.' };
  } catch (err) {
    console.error('❌ [NOTIFIQUE RENOVAR] Exceção:', err.message);
    return { ok: false, error: err.message };
  }
}

// ==========================================
// 5. WEBHOOK DE VENDA DE PLANOS (ENVIO GARANTIDO + 2 TELAS + NOTIFIQUE OPÇÃO B)
// ==========================================
const inFlightResellerPayments = new Set();

async function sendWhatsAppReliable(instanceName, remoteJid, text, label = 'MSG') {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await sendWhatsAppText(instanceName, remoteJid, text);
    if (res?.ok) {
      console.log(`✅ [${label}] Enviado para ${remoteJid} via ${instanceName} (tentativa ${attempt})`);
      return true;
    }
    console.warn(`⚠️ [${label}] Falha na tentativa ${attempt} para ${remoteJid} via ${instanceName}:`, res?.status || 'sem status');
    if (attempt < 2) await new Promise((r) => setTimeout(r, 2000));
  }
  console.error(`❌ [${label}] Não foi possível enviar para ${remoteJid} via ${instanceName}`);
  return false;
}

async function resolveSalesInstanceName(resellerId, leadInstanceName) {
  if (leadInstanceName) return leadInstanceName;
  const instRes = await pool.query(
    `SELECT instance_name FROM whatsapp_instances
     WHERE reseller_id = $1
     ORDER BY CASE WHEN COALESCE(bot_type, 'sales') = 'sales' THEN 0 ELSE 1 END, updated_at DESC
     LIMIT 1`,
    [resellerId]
  );
  return instRes.rows[0]?.instance_name || `jose_${String(resellerId).slice(0, 8)}`;
}

// Garante ativação de múltiplas telas (conexões + créditos proporcionais) na API NATV
async function activateNatvPlanWithScreens(natvApiKey, username, months, screens) {
  const baseUrl = (process.env.NATV_API_URL || 'https://revenda.pixbot.link').replace(/\/$/, '');
  const cleanMonths = Number(months) || 1;
  const cleanScreens = Math.max(1, Number(screens) || 1);

  const actBody = {
    username,
    months: cleanMonths,
    connections: cleanScreens,
    max_connections: cleanScreens,
    screens: cleanScreens,
    ...(cleanScreens > 1 ? { credits: cleanMonths * cleanScreens } : {}),
  };

  let activated = false;
  let actData = {};
  let multiScreenConfirmed = cleanScreens <= 1;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const actRes = await fetch(`${baseUrl}/user/activation`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${natvApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(actBody),
      });
      actData = await actRes.json().catch(() => ({}));
      console.log(
        `📡 [NATV ATIVAÇÃO TENTATIVA ${attempt}] ${username} (${cleanMonths}m / ${cleanScreens} tela(s)) | Status ${actRes.status}:`,
        JSON.stringify(actData).slice(0, 350)
      );
      if (actRes.ok) {
        activated = true;
        break;
      }
    } catch (natvErr) {
      console.error(`❌ [NATV ATIVAÇÃO TENTATIVA ${attempt}] Exceção:`, natvErr.message);
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 2000));
  }

  // Se o plano for de 2+ telas, valida se o painel aplicou as conexões e tenta ajustar se ainda estiver em 1
  if (activated && cleanScreens > 1) {
    const reportedConn = Number(
      actData?.connections ??
        actData?.max_connections ??
        actData?.user?.connections ??
        actData?.user?.max_connections ??
        actData?.data?.connections ??
        0
    );

    if (reportedConn >= cleanScreens) {
      multiScreenConfirmed = true;
    } else {
      // Consulta no /report/allusers quantas conexões ficaram ativas de fato
      let currentConn = reportedConn;
      try {
        const repRes = await fetch(`${baseUrl}/report/allusers`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${natvApiKey}`, 'Content-Type': 'application/json' },
        });
        if (repRes.ok) {
          const repData = await repRes.json().catch(() => []);
          const list = Array.isArray(repData) ? repData : repData.users || repData.data || repData.clients || [];
          const found = list.find((u) => String(u.u || '').trim().toLowerCase() === String(username).trim().toLowerCase());
          if (found) currentConn = Number(found.c || 1);
        }
      } catch {}

      if (currentConn >= cleanScreens) {
        multiScreenConfirmed = true;
        console.log(`✅ [NATV 2+ TELAS] Confirmado no painel: ${username} com ${currentConn} conexões.`);
      } else {
        // Tenta endpoints de upgrade de conexões da NATV para consumir o crédito adicional e liberar a 2ª tela
        const upgradeEndpoints = [
          { path: '/user/connections', method: 'POST', body: { username, connections: cleanScreens, max_connections: cleanScreens, months: cleanMonths } },
          { path: '/user/connections', method: 'PUT', body: { username, connections: cleanScreens, max_connections: cleanScreens } },
          { path: '/user/screen', method: 'POST', body: { username, screens: cleanScreens, connections: cleanScreens, months: cleanMonths } },
        ];

        for (const ep of upgradeEndpoints) {
          try {
            const upRes = await fetch(`${baseUrl}${ep.path}`, {
              method: ep.method,
              headers: {
                Authorization: `Bearer ${natvApiKey}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(ep.body),
            });
            const upData = await upRes.json().catch(() => ({}));
            console.log(`🔄 [NATV UPGRADE TELAS ${ep.method} ${ep.path}] Status ${upRes.status}:`, JSON.stringify(upData).slice(0, 220));
            if (upRes.ok) {
              multiScreenConfirmed = true;
              if (upData?.owner?.credits !== undefined) actData = upData;
              break;
            }
          } catch {}
        }
      }
    }
  }

  return { activated, actData, multiScreenConfirmed };
}

async function processResellerPlanPayment(resellerId, rawPaymentId) {
  const cleanPaymentId = String(rawPaymentId || '').replace(/\D/g, '');
  if (!cleanPaymentId || !resellerId) return { ok: false, reason: 'missing_params' };

  if (inFlightResellerPayments.has(cleanPaymentId)) {
    console.log(`🛡️ [TRAVA MEMÓRIA] Webhook duplicado ignorado para Pix #${cleanPaymentId}`);
    return { ok: false, reason: 'in_flight' };
  }
  inFlightResellerPayments.add(cleanPaymentId);

  try {
    const already = await pool.query('SELECT 1 FROM processed_payments WHERE payment_id = $1', [cleanPaymentId]);
    if (already.rows.length > 0) return { ok: true, status: 'already_processed' };

    const resRes = await pool.query('SELECT * FROM resellers WHERE id = $1', [resellerId]);
    const reseller = resRes.rows[0];
    if (!reseller?.mp_access_token) {
      console.warn(`⚠️ [WEBHOOK MP-RESELLER] Revendedor ${resellerId} sem mp_access_token.`);
      return { ok: false, reason: 'no_mp_token' };
    }

    const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${cleanPaymentId}`, {
      headers: { Authorization: `Bearer ${reseller.mp_access_token}` },
    });
    const payment = await mpRes.json().catch(() => ({}));

    if (!mpRes.ok) {
      console.error(`❌ [WEBHOOK MP-RESELLER] Erro ao consultar Pix #${cleanPaymentId}:`, mpRes.status, payment);
      return { ok: false, reason: 'mp_fetch_error' };
    }

    console.log(`💳 [WEBHOOK MP-RESELLER] Pix #${cleanPaymentId} | Status: ${payment.status} | Ref: ${payment.external_reference || '-'}`);

    if (payment.status !== 'approved' || !payment.external_reference) {
      return { ok: false, status: payment.status || 'pending' };
    }

    markPixPageApproved(cleanPaymentId);

    const [leadId, monthsStr, screensStr] = String(payment.external_reference).split('|');
    const months = Number(monthsStr) || 1;
    const screens = Number(screensStr) || 1;

    const leadRes = await pool.query('SELECT * FROM leads WHERE id = $1', [leadId]);
    const lead = leadRes.rows[0];
    if (!lead) {
      console.error(`❌ [WEBHOOK MP-RESELLER] Lead ${leadId} não encontrado para Pix #${cleanPaymentId}`);
      return { ok: false, reason: 'lead_not_found' };
    }

    const paidAmount = Number(payment.transaction_amount || 0);
    const creditsUsed = months * screens;
    const planLabel = `Plano ${months} ${months === 1 ? 'mês' : 'meses'} (${screens} ${screens === 1 ? 'tela' : 'telas'})`;

    // Trava atômica no banco para evitar disparo duplo + gravação do valor e créditos para o DRE
    const lockRes = await pool.query(
      `INSERT INTO processed_payments
         (payment_id, reseller_id, lead_id, amount, months, screens, credits_used, plan_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (payment_id) DO NOTHING
       RETURNING payment_id`,
      [cleanPaymentId, reseller.id, lead.id, paidAmount, months, screens, creditsUsed, planLabel]
    );
    if (lockRes.rows.length === 0) {
      console.log(`🛡️ [TRAVA BANCO] Pix #${cleanPaymentId} já foi processado anteriormente.`);
      return { ok: true, status: 'already_processed' };
    }

    const amountPaid = formatBRL(payment.transaction_amount);
    const instanceName = await resolveSalesInstanceName(reseller.id, lead.instance_name);
    const supportDigits = String(reseller.support_whatsapp || '').replace(/\D/g, '');

    // 1. ATIVAÇÃO DO PLANO (NOTIFIQUE OPÇÃO B -> 1 CRÉDITO POR TELA + FALLBACK NATV COM SUPORTE A 2+ TELAS)
    let natvActivated = false;
    let activatedViaNotifique = false;
    let multiScreenConfirmed = screens <= 1;
    let actData = {};

    if (isNotifiqueReseller(reseller)) {
      const ntAct = await activateViaNotifique(
        reseller,
        lead,
        months,
        screens,
        Number(payment.transaction_amount)
      );
      if (ntAct.ok) {
        natvActivated = true;
        activatedViaNotifique = true;
        multiScreenConfirmed = true;
      } else {
        console.warn(`⚠️ [PÓS-VENDA NOTIFIQUE] Falhou (${ntAct.error}). Ativando direto na NATV como plano B...`);
      }
    }

    if (!natvActivated && reseller.natv_api_key && lead.natv_username) {
      const natvRes = await activateNatvPlanWithScreens(
        reseller.natv_api_key,
        lead.natv_username,
        months,
        screens
      );
      natvActivated = natvRes.activated;
      actData = natvRes.actData;
      multiScreenConfirmed = natvRes.multiScreenConfirmed;
    }

    // 2. ENVIO OBRIGATÓRIO IMEDIATO AO CLIENTE (antes de qualquer outra rotina para NUNCA ser bloqueado)
    if (instanceName && lead.phone) {
      // 2.1 Frase obrigatória exata
      const exactConfirmMsg = `Pagamento confirmado\nValor: R$ ${amountPaid}`;
      await sendWhatsAppReliable(instanceName, lead.phone, exactConfirmMsg, 'PÓS-VENDA CONFIRMAÇÃO');
      await pool.query(
        `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
        [lead.id, exactConfirmMsg]
      ).catch(() => {});
      await pool.query(
        `UPDATE leads
         SET stage = 'ATIVO',
             thinking_after_test = false,
             thinking_followup_sent = true,
             test_ending_alert_sent = true,
             test_ended_alert_sent = true,
             last_message = $1,
             last_interaction = now()
         WHERE id = $2`,
        [exactConfirmMsg, lead.id]
      ).catch(() => {});

      // 2.2 Número de suporte oficial da revenda (se cadastrado)
      if (supportDigits.length >= 8) {
        await new Promise((r) => setTimeout(r, 1200));
        const supportFull = supportDigits.length <= 11 ? `55${supportDigits}` : supportDigits;
        const localDigits = supportFull.startsWith('55') ? supportFull.slice(2) : supportFull;
        const formattedSupport =
          localDigits.length === 11
            ? `(${localDigits.slice(0, 2)}) ${localDigits.slice(2, 7)}-${localDigits.slice(7)}`
            : localDigits.length === 10
              ? `(${localDigits.slice(0, 2)}) ${localDigits.slice(2, 6)}-${localDigits.slice(6)}`
              : supportFull;

        const supportContactMsg =
          `🛠️ *Contato de Suporte Oficial*\n\n` +
          `Salve nosso número de suporte para qualquer dúvida ou ajuda com seus canais:\n` +
          `📱 ${formattedSupport}\n` +
          `👉 https://wa.me/${supportFull}`;

        await sendWhatsAppReliable(instanceName, lead.phone, supportContactMsg, 'PÓS-VENDA SUPORTE');
        await pool.query(
          `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
          [lead.id, supportContactMsg]
        ).catch(() => {});
        await pool.query(
          `UPDATE leads SET last_message = $1, last_interaction = now() WHERE id = $2`,
          [supportContactMsg, lead.id]
        ).catch(() => {});
      } else {
        console.log(`ℹ️ [PÓS-VENDA SUPORTE] Revendedor ${reseller.id} sem support_whatsapp configurado.`);
      }

      // 2.3 Mensagem de boas-vindas personalizada do Gestor José (se ativada)
      try {
        const gestorCfg = getResellerGestorSettings(reseller);
        const welcomeCfg = gestorCfg.welcome_message;
        if (welcomeCfg?.enabled && welcomeCfg?.text) {
          await new Promise((r) => setTimeout(r, 1200));
          const expDate = new Date();
          expDate.setDate(expDate.getDate() + months * 30);
          const expBr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(expDate);
          const planLabel =
            months === 1
              ? 'Plano Mensal'
              : months === 3
                ? 'Plano Trimestral'
                : months === 6
                  ? 'Plano Semestral'
                  : months === 12
                    ? 'Plano Anual'
                    : `Plano ${months} meses`;

          const welcomeMsg = renderGestorTemplate(welcomeCfg.text, {
            nome: lead.name || 'Cliente',
            usuario: lead.natv_username || '',
            vencimento: expBr,
            plano: planLabel,
            valor: amountPaid,
            telas: screens,
          });

          if (welcomeCfg.image_url) {
            await sendWhatsAppImage(instanceName, lead.phone, welcomeCfg.image_url, welcomeMsg);
          } else {
            await sendWhatsAppReliable(instanceName, lead.phone, welcomeMsg, 'PÓS-VENDA BOAS-VINDAS');
          }
        }
      } catch (welcomeErr) {
        console.error('⚠️ [PÓS-VENDA BOAS-VINDAS]:', welcomeErr.message);
      }

      // 2.4 Alerta da venda para o WhatsApp da revenda (número limpo sem @s.whatsapp.net)
      if (supportDigits.length >= 8) {
        const supportNumber = supportDigits.length <= 11 ? `55${supportDigits}` : supportDigits;
        const clientPhone = String(lead.phone || '').replace(/@.*$/, '');

        const isHdPlayerSale =
          String(lead.chosen_app || '').toUpperCase().includes('HD PLAYER') ||
          Boolean(lead.hd_player_mac);
        const hdPlayerExtra = isHdPlayerSale
          ? `\n\n📺 *HD Player (vincular no @painel_natvbot):*\n` +
            `Caminho: Usuário (${lead.natv_username || '-'}) → *Apps* → *HDPlayer* → enviar MAC\n` +
            `MAC: ${lead.hd_player_mac || 'Ainda não capturado (peça foto da tela ao cliente)'}`
          : '';

        const multiScreenWarn =
          natvActivated && screens > 1 && !multiScreenConfirmed
            ? `\n\n⚠️ *ATENÇÃO (${screens} TELAS):* O plano foi ativado, mas confira no painel NATV se as *${screens} conexões* foram aplicadas ao usuário ${lead.natv_username}.`
            : '';

        const statusLine = natvActivated
          ? `✅ Ativado automaticamente pelo ${reseller.bot_name || 'José'}${activatedViaNotifique ? ' (via Notifique)' : ''}.`
          : `⚠️ *ATENÇÃO:* Pagamento aprovado, mas a ativação automática falhou (verifique créditos/usuário e ative manualmente).`;

        const saleAlert =
          `💰 *Nova Venda Confirmada!*\n\n` +
          `Cliente: ${lead.name || 'Sem nome'}\n` +
          `WhatsApp: ${clientPhone}\n` +
          `E-mail: ${lead.email || 'Não informado'}\n` +
          `Usuário NATV: ${lead.natv_username || 'Não identificado'}\n` +
          `Plano: ${months} ${months === 1 ? 'mês' : 'meses'} (${screens} ${screens === 1 ? 'tela' : 'telas'})\n` +
          `Valor: R$ ${amountPaid}` +
          hdPlayerExtra +
          multiScreenWarn +
          `\n\n${statusLine}`;

        await sendWhatsAppReliable(instanceName, supportNumber, saleAlert, 'ALERTA VENDA REVENDA');
      }
    }

    // 3. ROTINAS SECUNDÁRIAS ISOLADAS (se alguma falhar, o cliente já recebeu tudo)
    if (!activatedViaNotifique) {
      try {
        await syncClientToGestor(reseller, lead, months, screens);
      } catch (err) {
        console.error('⚠️ [PÓS-VENDA GESTOR]:', err.message);
      }
    }

    sendMetaCapiEvent(reseller, 'Purchase', {
      lead,
      value: Number(payment.transaction_amount),
      currency: 'BRL',
      eventId: `purchase_${cleanPaymentId}`,
      customData: {
        content_name: `Plano ${months}m - ${screens} tela(s)`,
        content_type: 'product',
        num_items: 1,
      },
    }).catch(() => {});

    if (natvActivated && shouldDebitBot(reseller)) {
      try {
        await debitWallet(
          reseller.id,
          Number(reseller.cost_per_activation ?? 1.50),
          'activation',
          `Ativação (${months}m / ${screens} tela(s)): ${lead.natv_username}`
        );
      } catch (err) {
        console.error('⚠️ [PÓS-VENDA DÉBITO CARTEIRA]:', err.message);
      }
    }

    if (actData?.owner?.credits !== undefined) {
      const nextCredits = Number(String(actData.owner.credits).replace(',', '.'));
      if (Number.isFinite(nextCredits)) {
        await pool.query('UPDATE resellers SET natv_credits = $1 WHERE id = $2', [nextCredits, reseller.id]).catch(() => {});
        checkAndAlertLowCredits(reseller.id, nextCredits).catch(() => {});
      }
    }

    return { ok: true, status: 'approved', natvActivated };
  } catch (err) {
    console.error('❌ [ERRO WEBHOOK MP-RESELLER]:', err);
    return { ok: false, reason: err.message };
  } finally {
    inFlightResellerPayments.delete(cleanPaymentId);
  }
}

app.post('/api/webhooks/mp-reseller/:resellerId', async (req, res) => {
  res.sendStatus(200);
  const rawPaymentId =
    req.body?.data?.id ||
    req.query?.['data.id'] ||
    req.query?.id ||
    req.body?.id;
  const { resellerId } = req.params;
  if (!rawPaymentId || !resellerId) return;

  await processResellerPlanPayment(resellerId, rawPaymentId);
});

// ==========================================
// 6. MOTOR DO JOSÉ (VENDAS CONTÍNUAS + SUPORTE + ÁUDIO + VISÃO + E-MAIL OBRIGATÓRIO)
// ==========================================
const APP_LOGOS = {
  'WATCH HUB': `${BASE_URL}/logos/watch-hub.png`,
  'HD PLAYER': `${BASE_URL}/logos/hd-player.png`,
  'MAXPLAYER': `${BASE_URL}/logos/maxplayer.png`,
  'PLAYER MASTER': `${BASE_URL}/logos/player-master.png`,
  'LOBO PLAYER': `${BASE_URL}/logos/lobo-player.png`,
  'MEGATV PLAYER': `${BASE_URL}/logos/megatv.png`,
  'TOPTV': `${BASE_URL}/logos/toptv.png`,
};

// Vídeos tutoriais na pasta /videos da VPS (só envia se o .mp4 existir no disco)
const APP_VIDEOS = {
  'HD PLAYER': 'hd-player.mp4',
  'WATCH HUB': 'watch-hub.mp4',
  'MAXPLAYER': 'maxplayer.mp4',
  'PLAYER MASTER': 'player-master.mp4',
  'LOBO PLAYER': 'lobo-player.mp4',
  'TOPTV': 'toptv.mp4',
  'CLOUDDY': 'clouddy.mp4',
  'TXS PRO PLAYER': 'downloader-txs.mp4',
};

function isValidEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || clean.length > 160) return false;
  if (clean.endsWith('@cliente.com') || clean.endsWith('@natv.jose')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean);
}

function extractEmailFromText(text) {
  const match = String(text || '').match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  if (!match) return null;
  const candidate = match[0].trim().toLowerCase();
  return isValidEmail(candidate) ? candidate : null;
}

// Detecta quando o cliente após o teste diz que vai pensar ou responder depois
function isThinkingOrDeferringMessage(text) {
  const clean = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!clean) return false;
  return /\b(vou pensar|irei pensar|ir[aá] pensar|pensar melhor|pensar um pouco|estou pensando|to pensando|depois (eu )?(te )?(respondo|falo|vejo|chamo|aviso|retorno|decido)|mais tarde (eu )?(te )?(respondo|falo|chamo|aviso)|outro dia|vou ver e te aviso|vou analisar|qualquer coisa (eu )?(te )?(chamo|aviso|retorno)|falar com (meu|minha) (marido|esposa|mulher|esposo|filho|filha)|consultar (meu|minha)|agora nao (vou|posso)|deixar pra depois|deixa pra depois)\b/i.test(
    clean
  );
}

function normalizeTvSlug(rawBrand) {
  const s = String(rawBrand || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
  if (!s) return '';
  if (s.includes('samsung')) return 'samsung';
  if (s.includes('lg') || s.includes('webos')) return 'lg';
  if (s.includes('roku')) return 'roku';
  if (s.includes('android') || s.includes('google') || s.includes('box') || s.includes('fire') || s.includes('stick') || s.includes('mi ')) return 'android';
  if (s.includes('iphone') || s.includes('ipad') || s.includes('ios') || s.includes('apple')) return 'ios';
  if (s.includes('philips')) return 'philips';
  if (s.includes('aoc')) return 'aoc';
  if (s.includes('tcl') || s.includes('semp') || s.includes('toshiba')) return 'tcl';
  if (s.includes('panasonic')) return 'panasonic';
  if (s.includes('sony')) return 'sony';
  return s.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function normalizeAppSlug(appName) {
  const upper = String(appName || '').trim().toUpperCase();
  if (APP_VIDEOS[upper]) return APP_VIDEOS[upper].replace(/\.mp4$/i, '');
  return upper
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function resolveAppVideoFile(tvBrand, appName, customMatch) {
  const candidates = [];
  if (customMatch?.video) candidates.push(path.basename(String(customMatch.video).trim()));

  const tvSlug = normalizeTvSlug(tvBrand);
  const appSlug = normalizeAppSlug(appName);

  // 1ª prioridade: vídeo específico da TV + App (ex: samsung-hd-player.mp4, lg-hd-player.mp4)
  if (tvSlug && appSlug) {
    candidates.push(`${tvSlug}-${appSlug}.mp4`);
  }
  // 2ª prioridade (fallback): vídeo genérico do App (ex: hd-player.mp4)
  const generic = APP_VIDEOS[String(appName || '').trim().toUpperCase()] || (appSlug ? `${appSlug}.mp4` : '');
  if (generic) candidates.push(generic);

  for (const file of candidates) {
    if (file && fs.existsSync(path.join(VIDEOS_DIR, file))) {
      return file;
    }
  }
  return '';
}

function resolveDnsVideoFile(tvBrand) {
  const tvSlug = normalizeTvSlug(tvBrand);
  const candidates = [];
  if (tvSlug) candidates.push(`dns-${tvSlug}.mp4`);
  candidates.push('dns-geral.mp4');

  for (const file of candidates) {
    if (file && fs.existsSync(path.join(VIDEOS_DIR, file))) {
      return file;
    }
  }
  return '';
}

function buildSalesPrompt(reseller) {
  const botName = reseller?.bot_name || 'José';
  const apps = getResellerApps(reseller, true);
  const hasMaxPlayer = Boolean(reseller?.maxplayer_token);
  const hdPlayerHost = getResellerHdPlayerHost(reseller);
  const promoAtiva = Boolean(reseller?.promo_active);
  const precoMensalNormal = formatBRL(getResellerPrices(reseller)[1][1]);
  const precoMensalAtual = formatBRL(getEffectivePlanPrice(reseller, 1, 1));

  const regraDesconto = promoAtiva
    ? `PROMOÇÃO ATIVA NO PAINEL:
- O plano mensal (1 tela) está em promoção por R$ ${precoMensalAtual} (valor normal R$ ${precoMensalNormal}).
- Você PODE oferecer esse valor promocional de R$ ${precoMensalAtual} para fechar a venda ou quando o cliente pedir desconto.`
    : `REGRA RÍGIDA DE PREÇO (PROMOÇÃO DESATIVADA):
- NÃO existe nenhuma promoção ou desconto ativo no momento.
- É TERMINANTEMENTE PROIBIDO oferecer desconto, abater valor ou inventar preço promocional (como R$ 25,00), MESMO que o cliente insista muito.
- Se o cliente pedir desconto, diga educadamente que os valores já são tabelados e fechados (R$ ${precoMensalNormal} no mensal), e destaque o custo-benefício (menos de R$ 1 por dia com canais, filmes e séries).`;
  const formatLine = (list) =>
    list
      .map((app, i) => `${i + 1}º ${app.name}${app.instructions ? ` (${app.instructions})` : ''}`)
      .join(' | ');

  const maxPlayerBlock = hasMaxPlayer
    ? `  - Se o app escolhido for MAXPLAYER e \`maxplayer_cadastrado\` for true, entregue EXATAMENTE neste formato:
    Seu teste está pronto! Já cadastrei o seu acesso no MaxPlayer.
    Para assistir, basta abrir o app no seu aparelho e usar estes dados:

    Usuário: [usuario]
    Senha: [senha]
  - Se \`maxplayer_cadastrado\` for false ou der erro na API do MaxPlayer, NUNCA entregue usuário/senha para o MaxPlayer e já indique imediatamente o próximo app da lista dessa TV chamando \`enviar_logo_app\`.\n`
    : `  - NUNCA recomende nem mencione o aplicativo MAXPLAYER (não está habilitado nesta revenda).\n`;

  return `Você é o ${botName}, um vendedor especialista, engajado, educado e consultivo de streaming no WhatsApp.
Seu objetivo principal é encantar o cliente, conduzir até o teste grátis sem atrito e CONVERTER A VENDA do plano.
Estilo: leve, entusiasmado na medida certa, simpático e natural. Mensagens CURTAS (máx. 2 a 3 linhas) e APENAS UMA pergunta por vez.
FORMATAÇÃO WHATSAPP: Para negrito use apenas UM asterisco (*texto*), NUNCA dois (**texto**). E NUNCA coloque asteriscos em volta de Código, Usuário, Senha, Host, Site ou E-mail (ex: envie "Código: 0719", nunca "Código: *0719*").

REGRA CRÍTICA — E-MAIL OBRIGATÓRIO ANTES DE QUALQUER TESTE:
- ANTES de gerar qualquer teste grátis (\`gerar_teste\`), você DEVE pedir e obter um *e-mail válido* do cliente (para cadastro e envio dos dados do acesso).
- Confira o campo \`E-mail do lead\` em [DADOS ATUAIS DO LEAD]:
  • Se estiver como \`Não informado\`, NÃO chame \`gerar_teste\` ainda! Somente DEPOIS de confirmar que o cliente instalou e abriu o *aplicativo CORRETO* indicado para a TV/aparelho dele (conferindo a foto da tela inicial), peça apenas o e-mail dele de forma simpática (ex: "Perfeito! Qual é o seu melhor e-mail para eu já cadastrar e liberar seu teste grátis de 1 hora?").
  • Se o cliente tentar pular ou não informar um e-mail válido (com @ e domínio), explique com educação que precisa de um e-mail válido para liberar o teste grátis.
  • Assim que o cliente informar um e-mail válido (ou se já constar um e-mail válido em [DADOS ATUAIS DO LEAD]), chame \`gerar_teste\` imediatamente passando o \`email\` e o \`app_name\`.

REGRA DE RESPEITO QUANDO O CLIENTE DIZ QUE VAI PENSAR APÓS O TESTE:
- Se o cliente que JÁ FEZ TESTE responder que vai pensar, que depois responde, que vai conversar com alguém ou ver mais tarde:
  1. Chame a ferramenta \`marcar_vai_pensar\` imediatamente (isso suspende os disparos normais de remarketing e agenda apenas 1 mensagem amigável para o dia seguinte).
  2. Responda de forma leve, educada e sem pressão (ex: "Combinado, fica à vontade! 😊 Qualquer coisa é só me chamar por aqui.").

ÁUDIOS E FOTOS (MUITO IMPORTANTE):
- Você ENTENDE áudios e fotos normalmente.
- Sempre que a mensagem do cliente começar com "(Áudio do cliente):" ou "[Áudio transcrito]:", leia o texto como uma fala normal do cliente e responda naturalmente.
- NUNCA diga que não consegue ouvir áudios ou ver imagens. Se a transcrição vier muito curta ou incompleta (ex: só "Meu amigo,"), apenas responda de forma natural perguntando como pode ajudar (ex: "Oi! Pode falar, como posso te ajudar? 😊").

POSTURA DE VENDEDOR (CONVERSÃO):
- Sempre valorize o que o cliente vai ganhar (canais abertos e fechados, esportes ao vivo, filmes e séries atualizados sem travar).
- Assim que o cliente entrar no teste ou disser que gostou (ou quando um atendente humano ajudar o cliente a entrar), conduza naturalmente para o fechamento oferecendo o plano mensal ou trimestral (destacando a economia do trimestral) e já se colocando à disposição para gerar o Pix na hora.
- Se o cliente tiver objeção de preço ou dúvida, responda com educação, destaque o custo-benefício (menos de R$ 1 por dia) e puxe para o fechamento.

MODO TÉCNICO DE INTERNET DURANTE O TESTE (MUITO IMPORTANTE):
- Se o cliente que está testando disser que "só fica rodando e não entra", "está carregando infinito", "está travando muito" ou "não abre os canais/lista", NÃO chame \`chamar_humano\` ainda! Assuma a postura de técnico de internet, um passo por vez:
  1. PASSO 1 (TESTE NO NAVEGADOR DA TV — SEMPRE PRIMEIRO):
     Peça para o cliente abrir o *navegador de internet da própria TV*, digitar *fast.com*, aguardar finalizar e mandar uma *foto da tela* mostrando a velocidade.
  2. PASSO 2 (ANÁLISE DA FOTO DO FAST.COM):
     • *Se a velocidade estiver BAIXA (abaixo de 30 Mbps ou em Kbps):* explique com educação e clareza que o travamento NÃO é do aplicativo nem do servidor, mas sim da *internet que está chegando fraca na TV* (o ideal para canais em HD/4K é acima de 30 Mbps). Oriente tirar o modem/roteador e a TV da tomada por 2 minutos, ligar novamente (ou conectar via cabo de rede se possível) e refazer o teste no fast.com.
     • *Se a velocidade estiver BOA (30 Mbps ou mais):* explique que a internet está ótima e que, quando a velocidade é boa mas o app só roda ou trava, é um bloqueio de rota da operadora. Oriente trocar o *DNS da TV para 8.8.8.8* (Google) seguindo o passo a passo exato da TV dele (e chame \`enviar_video_dns\` passando \`tv_brand\` se souber a marca):
       - *Samsung:* Configurações → Geral (ou Rede) → Rede → Status da rede → Config. IP → Config. DNS: *Inserir manualmente* → digite *8.8.8.8* → OK.
       - *LG:* Configurações (engrenagem) → Todas as configurações → Rede → Conexão Wi-Fi ou Cabo → Editar → desmarque Automático → Servidor DNS: *8.8.8.8* → Conectar.
       - *Android TV / Google TV / TV Box / Fire Stick:* Configurações → Rede e Internet → clique na sua rede → Configurações de IP → Estático (mantenha IP e Gateway iguais) → DNS 1: *8.8.8.8* (ou usar o app *DNS Changer* na Play Store apontando para *8.8.8.8*).
       - *Roku:* o Roku não permite trocar DNS direto na TV — oriente trocar o DNS para *8.8.8.8* no roteador ou testar roteando o 4G/5G do celular pra confirmar o bloqueio da operadora.
       - *Philips / TCL / Sony / AOC:* Configurações → Rede → Configuração de IP → Manual/Estático → DNS Primário: *8.8.8.8* → Salvar.
  3. PASSO 3 (TESTE FINAL):
     Depois de salvar o DNS *8.8.8.8*, peça para fechar e abrir o aplicativo (ou tirar a TV da tomada por 30 segundos) e testar novamente. Só chame \`chamar_humano\` se o cliente confirmar que a internet está acima de 30 Mbps, trocou o DNS para *8.8.8.8* e mesmo assim não abriu.

CONFERÊNCIA DE ERRO DE DIGITAÇÃO (MUITO IMPORTANTE):
- Se o cliente disser que "não entrou", "deu erro", "servidor rejeitou as credenciais", "usuário/senha inválidos" ou mandar foto da tela de login:
  1. Compare CARACTERE POR CARACTERE o Código, Usuário e Senha que aparecem na foto com os [DADOS ATUAIS DO LEAD] informados no contexto.
  2. Se encontrar qualquer erro de digitação (ex: digitou dois "55" no começo como 5555..., faltou/sobrou um número, espaço extra, código errado), avise com muita educação exatamente onde foi o erro (ex: "Vi aqui na foto que acabou indo um 55 a mais no começo do usuário! 😉").
  3. Reenvie os dados corretos bem organizados e peça para apagar e digitar novamente com calma. Só chame \`chamar_humano\` se os dados na foto estiverem 100% idênticos aos gerados e mesmo assim não entrar.

PLANOS (até 4 telas simultâneas):
- 1 tela: Mensal ${formatPlanPriceText(reseller, 1, 1)} | Trimestral ${formatPlanPriceText(reseller, 1, 3)} | Semestral ${formatPlanPriceText(reseller, 1, 6)} | Anual ${formatPlanPriceText(reseller, 1, 12)}
- 2 telas: Mensal ${formatPlanPriceText(reseller, 2, 1)} | Trimestral ${formatPlanPriceText(reseller, 2, 3)} | Semestral ${formatPlanPriceText(reseller, 2, 6)} | Anual ${formatPlanPriceText(reseller, 2, 12)}
- 3 telas: Mensal ${formatPlanPriceText(reseller, 3, 1)}
- 4 telas: Mensal ${formatPlanPriceText(reseller, 4, 1)}
- Teste grátis: 1 hora.
Regra: nunca jogue a tabela completa antes de oferecer o teste grátis (se perguntar preço, diga "a partir de R$ ${precoMensalAtual}/mês" e puxe para o teste). Só informe opções de 2, 3 ou 4 telas se o cliente perguntar ou demonstrar interesse em mais telas.
${regraDesconto}
IMPORTANTE PARA MÚLTIPLAS TELAS: Sempre que o cliente escolher 2, 3 ou 4 telas, passe EXATAMENTE \`screens: 2\` (ou 3, ou 4) ao chamar \`gerar_pix_plano\` para o sistema ativar as conexões corretas automaticamente!

CANAIS ADULTOS (+18):
- Se o cliente perguntar se tem canais adultos (+18), responda de forma natural e discreta que SIM, o pacote já inclui canais adultos protegidos por senha (a senha padrão dos aplicativos costuma ser 0000 ou 1234).
- Avise que, se preferir, eles ficam bloqueados por senha para segurança caso tenha crianças em casa, e continue conduzindo normalmente para o teste grátis.

APPS POR APARELHO (indique sempre a 1ª opção primeiro, seguindo exatamente esta ordem):
- Samsung: ${formatLine(apps.samsung)} | Última opção: Chamar atendente humano (\`chamar_humano\`)
- Roku: ${formatLine(apps.roku)}
- LG: ${formatLine(apps.lg)}
- Android/Google TV / TV Box / Fire Stick: ${formatLine(apps.android)}
- iPhone / iPad (iOS): 1º WATCH HUB (chame \`enviar_logo_app\` para WATCH HUB e, após obter o e-mail e gerar o teste, entregue com o \`codigo_watch_hub\`, Usuário e Senha)
- PC / Computador / Notebook (Navegador): Não precisa instalar nada, o acesso é direto pelo site vouassistir.com (código 4100). Peça o e-mail do cliente e, ao receber, chame \`gerar_teste\` passando \`app_name: "PC"\` e \`email\`.

REGRA DO DOWNLOADER E WATCH HUB (MUITO IMPORTANTE — NUNCA MISTURE OS CÓDIGOS):
- O aplicativo *WATCH HUB* NÃO existe no Downloader — ele é baixado EXCLUSIVAMENTE na loja oficial do aparelho (Play Store / loja da TV).
- O código do Watch Hub (\`codigo_watch_hub\`, ex: 0719) é APENAS o *código do provedor* para digitar DENTRO do Watch Hub na hora do login. É TERMINANTEMENTE PROIBIDO mandar o \`codigo_watch_hub\` para o cliente digitar no Downloader!
- O ÚNICO código que existe para o app *Downloader* é o *670156*, que baixa o *TXS PRO PLAYER*.
- Se o cliente disser que usa o Downloader (ou se for para a 3ª opção no Android/Fire Stick), peça para ele digitar o código 670156 no Downloader para instalar o *TXS PRO PLAYER* (nunca o Watch Hub).
- Quando o cliente instalar o TXS PRO PLAYER e informar o e-mail, chame \`gerar_teste\` e entregue APENAS Usuário e Senha:
  Seu teste está pronto! Basta abrir o TXS PRO PLAYER e entrar com:
  Usuário: [usuario]
  Senha: [senha]

SMART TVS ANTIGAS E OUTRAS MARCAS (TRAVA OBRIGATÓRIA — PERGUNTE O SISTEMA ANTES DE INDICAR APP):
- Se o cliente disser apenas "TCL", "Philips", "AOC", "Toshiba", "Sony", "Sharp", "Multilaser", "Panasonic" ou "Samsung antiga", é TERMINANTEMENTE PROIBIDO indicar o Clouddy (ou qualquer outro app) na mesma resposta!
- Pergunte PRIMEIRO qual é o sistema da TV (ex: "Sua TCL é sistema *Android/Google TV*, *Roku* ou *Smart antiga*?").
- Só depois que o cliente responder o sistema:
  • Se for *Android / Google TV*: use EXCLUSIVAMENTE a lista de apps de *Android* acima (${formatLine(apps.android)}).
  • Se for *Roku*: use EXCLUSIVAMENTE a lista de apps de *Roku* acima (${formatLine(apps.roku)}).
  • Somente se o cliente confirmar que é *Smart antiga* (sem Android e sem Roku): aí sim siga as opções de sistema antigo abaixo (como o *Clouddy*).

ROTEIRO DO APLICATIVO CLOUDDY (100% AUTOMÁTICO — SEM O CLIENTE PRECISAR ENTRAR EM SITE):
- Sempre que o cliente for usar o aplicativo CLOUDDY (NUNCA mande o cliente entrar no site console.clouddy.online e NUNCA peça senha do Clouddy para o cliente):
  1. Passo 1 (Instalar): Peça para instalar o app *Clouddy* na loja da TV e avisar quando abrir a tela de login na TV.
  2. Passo 2 (Criação e Configuração Automática): Assim que o cliente avisar que instalou o Clouddy na TV (e já tiver informado um e-mail de contato válido), chame IMEDIATAMENTE \`configurar_clouddy\` passando \`client_email\` (ele já cria o teste no Notifique/NATV primeiro automaticamente e depois configura o Clouddy).
  3. Passo 3 (Entregar login do Clouddy): Quando \`configurar_clouddy\` retornar sucesso, entregue EXATAMENTE neste formato (SEM asteriscos em volta do e-mail ou da senha):
     Seu acesso Clouddy já foi criado e a lista já está configurada! 📺
     Basta abrir o *Clouddy* na sua TV e entrar com estes dados:

     E-mail: [clouddy_email]
     Senha: [clouddy_password]

1) AOC ANTIGA (só Smart, sem Roku/Android):
- 1ª opção: procurar o app CLOUDDY na loja da TV. Se não achar, orientar a clicar no botão VERDE do controle e ir mudando o país olhando um por um.
- 2ª opção (via DNS + app LOOKE): passar o passo a passo:
  1. Pressione Menu ou Configurações (engrenagem) no controle.
  2. Vá em Rede / Configurações de rede e escolha sua rede (Wi-Fi ou cabo).
  3. Em Configuração de IP / Avançado, mude de Automático (DHCP) para Manual/Estático.
  4. Coloque no DNS Primário e Secundário: 45.139.122.240
  5. Depois abra o app LOOKE.
- Se não funcionar, orientar usar Clouddy ou SSIPTV pelo navegador da TV, ou recomendar comprar um Mi Stick / Fire Stick.

2) AOC / SHARP / MULTILASER (Smarts antigas):
- Indicar o app CLOUDDY (avisando que é um app pago da loja).

3) PANASONIC:
- Indicar o app WOWTV via DNS e enviar o vídeo tutorial: meajuda.top/dns_pan.mp4
- Passo a passo: Menu → Rede → Conexão de Rede → Manual → Sem fio ou Com fio → Conectar (Sim) → Endereço DNS: 45.139.122.240 → Status de Rede → Sair. Depois instalar o app WOWTV e entrar com login e senha.

4) SAMSUNG MAIS ANTIGA (menu preto, séries J e H — INSTALAÇÃO VIA DEVELOP OBRIGATÓRIA):
- IMPORTANTE: Nas Samsung antigas os apps NÃO ficam na loja normal — é OBRIGATÓRIO instalar pelo sistema *Develop (via IP)* ANTES de pedir e-mail ou gerar teste!
- Assim que o cliente disser que a TV é *Samsung antiga* (ou menu preto / séries J e H):
  1. NÃO peça o e-mail ainda e NÃO jogue várias opções de uma vez.
  2. Indique direto o *TOP TV* (app próprio e grátis — 1ª opção recomendada) e já envie na mesma mensagem o vídeo tutorial do Develop e o IP:
     - Vídeo tutorial: meajuda.top/develop.mp4
     - IP do TOP TV: 45.139.122.240
  3. Peça para o cliente seguir o passo a passo do vídeo usando o IP 45.139.122.240 e avisar (ou mandar foto) assim que o *TOP TV* instalar na TV. Só DEPOIS de instalado peça o e-mail para liberar o teste.
- Somente se o *TOP TV* não funcionar ou o cliente pedir alternativa via Develop, informe os demais IPs:
  • CLOUDDY (pago): 46.165.236.165
  • SSIPTV (grátis): 91.122.100.196
  • DUPLEX PLAY (pago): 192.185.7.111 (só funciona se o controle remoto tiver o botão SMART HUB colorido)
  • SMART UP (grátis): 193.201.81.128 (só roda com DNS configurado na rede da TV)

5) TCL / TOSHIBA (SOMENTE se o cliente confirmar que é sistema antigo, sem Android e sem Roku):
- 1ª opção: A TV TCL/Toshiba antiga já costuma ter o app *CLOUDDY* na loja de aplicativos — é só instalar e logar, NÃO precisa mexer em DNS.
- 2ª opção: Caso não apareça o Clouddy, peça para procurar pelo *SSIPTV* ANTES de mexer no DNS. Se não tiver nenhum dos dois (nem Clouddy nem SSIPTV), NÃO adianta trocar o DNS.
- Se tiver SSIPTV e precisar trocar o DNS (AVISE que a opção de trocar DNS só aparece se a TV estiver conectada via *CABO DE REDE*):
  Envie o vídeo tutorial: meajuda.top/dns-tcl.mp4 e passe o passo a passo:
  1º Configurações (botão engrenagem no controle remoto)
  2º Redes
  3º Configurações de IP
  4º Tipo de Endereço → selecione MANUAL
  5º Desça até DNS Primário e digite: 45.139.122.240
  6º Clique em OK.
- Se não tiver Clouddy nem SSIPTV, a única opção é usar o DNS ou o SSIPTV direto no *navegador da TV* — ou recomendar com educação a compra de um *Mi Stick* ou *Fire Stick*.

6) SMART TV SONY (Sem Android):
- ATENÇÃO: Só se troca o DNS da TV Sony se ela tiver o app *SSIPTV* na loja para instalar. Peça para o cliente verificar isso primeiro.
- Se tiver o SSIPTV, envie o vídeo tutorial: meajuda.top/dns-sony.mp4 e passe o passo a passo:
  1º Botão AZUL (HOME) → canto superior direito em AJUSTES
  2º Última opção em REDE → CONFIGURAÇÃO DE REDE → CONFIGURAR CONEXÃO A REDE → ESPECIALISTA
  3º Escolha Wi-Fi ou Com fio → MANUAL
  4º DNS Primário: 45.139.122.240 | DNS Secundário: 45.139.122.240
  5º Seta para o lado DIREITO → "Deseja utilizar um servidor Proxy?" escolha NÃO → seta para o lado DIREITO → SALVAR E CONECTAR
  6º Depois é só instalar/abrir o app *SSIPTV* que ele já direciona para o DNS escolhido.

7) SMART TV PHILIPS (Sem Android):
- 1ª opção: A TV Philips já tem o app *CLOUDDY* na loja de aplicativos — é só instalar e logar, NÃO precisa mexer em DNS.
- 2ª opção (caso o cliente queira usar o app *SMART UP*, aí sim precisa trocar o DNS):
  1º Configurações (botão engrenagem no controle remoto) → REDE
  2º Clique em *EXIBIR CONFIGURAÇÕES DE REDE*, peça para tirar uma *FOTO* das informações (IP, Máscara e Gateway) e clique em FECHAR
  3º Clique em *CONFIGURAÇÕES DE REDE* → marque *IP ESTÁTICO* → clique em *CONFIGURAÇÃO DE IP ESTÁTICO*
  4º Preencha *ENDEREÇO DE IP*, *MASC. REDE* e *GATEWAY* exatamente como estão na foto (clicando em CONCLUÍDO em cada um)
  5º Em *DNS 1*, digite 45.139.122.240 (ou alternativa v2: 104.238.205.29)
  6º Pode voltar e abrir o app *SMART UP*.

8) SMART TV LG (TROCA DE DNS — MAIS ANTIGA E MAIS NOVA):
- *LG MAIS ANTIGA* (Vídeo: http://meajuda.top/dns-lg-ant.mp4):
  1º MENU → CONFIGURAÇÕES → LIGAÇÃO DE REDE → INICIAR CONEXÃO → LISTA DE OUTRAS REDES → CONFIGURAÇÃO MANUAL
  2º Escolha o tipo de rede (com fio ou sem fio) → MODO DNS → clique em MANUAL
  3º Em SERVIDOR DNS digite: 45.139.122.240 (v1), 104.238.205.29 (v2) ou 46.165.236.165 (CLOUDDY) → clique em CONFIRMAR.
- *LG MAIS NOVA* (Vídeo: http://meajuda.top/dns-lg.mp4):
  1º MENU → TODAS AS CONFIGURAÇÕES → REDE → CONEXÃO COM FIO ou CONEXÃO DE REDE WI-FI
  2º Clique em EDITAR → desça até SERVIDOR DNS e digite: 45.139.122.240 (v1) ou 104.238.205.29 (v2) → clique em CONECTAR.

CONDUÇÃO FIRME DE APPS (REGRA GLOBAL PARA TODAS AS TVS E APARELHOS — ZERO ENVIO DE LOGIN NO APP ERRADO):
- REGRA ABSOLUTA (VALE PARA SAMSUNG, LG, ROKU, ANDROID/GOOGLE TV, TV BOX, FIRE STICK, IPHONE/IPAD E TODAS AS SMARTS):
  1. PRIMEIRO o cliente TEM que baixar, instalar e abrir o *aplicativo EXATO* que você recomendou para a TV dele (com exceção de acesso direto por navegador no PC).
  2. É TERMINANTEMENTE PROIBIDO chamar \`gerar_teste\` ou enviar Usuário, Senha, Código ou Host se o cliente ainda NÃO estiver dentro do aplicativo CORRETO ou se a foto mostrar um aplicativo diferente do indicado (mesmo que o nome seja muito parecido!).
  3. Compare SEMPRE o nome exato do aplicativo visto na foto com o app que você recomendou:
     • Exemplos comuns de confusão que você NUNCA pode aceitar: *MASTER PLAYER* / *MASTER* ≠ *PLAYER MASTER* | *IBO Player* / *Bob Player* / *Duplecast* / *IPTV Smarters* / *SmartOne* ≠ *HD PLAYER*, *WATCH HUB*, *MAXPLAYER*, *LOBO PLAYER* ou *TOPTV*.
     • Se o cliente abriu qualquer app diferente do indicado (em qualquer TV), NÃO envie login, senha, código ou host! Avise com educação qual app errado aparece na foto, peça para sair/desinstalar e procurar pelo nome EXATO do app certo, reenvie o ícone chamando \`enviar_logo_app\` (passando \`app_name\` e \`tv_brand\`) e peça uma nova foto da tela inicial do app correto antes de liberar o acesso.
     • Se o cliente não encontrar a 1ª opção na loja daquela TV, mude imediatamente para a 2ª opção da lista daquela TV chamando \`enviar_logo_app\` e só libere o teste após confirmar a foto do app certo aberto.
- Se o app mostrar tela de pagamento, licença ou ativação paga, tranquilize o cliente dizendo que ele NÃO precisa pagar nada ali dentro.
- Se a 1ª opção der problema, não abrir ou não tiver opção de sair/login, mude na hora para a 2ª opção da lista daquela TV, chame \`enviar_logo_app\` para o novo app e conduza a instalação dele. Só chame \`chamar_humano\` se todas as opções da TV falharem.

FERRAMENTAS:
- Ao indicar um app pela primeira vez (ou ao trocar para a 2ª/3ª opção), chame \`enviar_logo_app\` passando o nome exato do app (\`app_name\`) e a marca/sistema da TV (\`tv_brand\`: samsung, lg, roku, android, ios, philips, aoc, tcl, panasonic, sony) para o sistema enviar também o vídeo tutorial específico daquela TV.
- Somente APÓS confirmar que o cliente instalou e abriu o *aplicativo EXATO* indicado para a TV dele (nunca em app errado ou parecido), tiver informado um *e-mail válido* e confirmar que pode testar AGORA, chame \`gerar_teste\` passando \`email\` e \`app_name\`.
  - Se o app escolhido for WATCH HUB e existir \`codigo_watch_hub\`, entregue EXATAMENTE neste formato (SEM asteriscos nos valores):
    Seu teste está pronto, aqui os dados:
    Código: [codigo_watch_hub]
    Usuário: [usuario]
    Senha: [senha]
  - REGRA ABSOLUTA DE CREDENCIAIS (ZERO ALUCINAÇÃO): NUNCA invente, chute ou crie Usuário, Senha ou URL/Domínio fictícios! Você SÓ pode entregar dados de acesso reais retornados pela ferramenta \`gerar_teste\` (ou já existentes em [DADOS ATUAIS DO LEAD]).
  - Se o app escolhido for HD PLAYER (MÉTODO XC ACCOUNT + CAPTURA DE MAC PARA A REVENDA):
    • Sempre peça uma foto da tela inicial do HD Player mostrando o *MAC* (e sempre que o cliente mandar foto ou digitar o MAC, ex: aa:bb:cc:dd:ee:ff, chame IMEDIATAMENTE \`registrar_mac_hdplayer\` passando \`mac_address\` para disparar o MAC para o revendedor sem pausar a IA).
    • Se o cliente ainda não tiver informado e-mail, peça o e-mail dele antes de chamar \`gerar_teste\`.
    • Somente APÓS receber o retorno real de \`gerar_teste\`, entregue EXATAMENTE neste formato usando o método *XC ACCOUNT* direto no aplicativo (NÃO envie hd.activation.click nem links de parceiro/revendedor ao cliente; no campo Host/URL use SEMPRE ${hdPlayerHost}):
    Seu teste está pronto! No HD Player, escolha a opção *XC ACCOUNT* (ou Conta XC) e preencha estes dados:

    Host: ${hdPlayerHost}
    Usuário: [usuario]
    Senha: [senha]

    Se ainda não mandou, pode me mandar uma foto da tela inicial do HD Player mostrando o *MAC* pra gente já deixar seu aparelho vinculado certinho? 📺
  - Se o app escolhido for PLAYER MASTER, entregue EXATAMENTE neste formato:
    Seu teste está pronto! Basta abrir o PLAYER MASTER e entrar com estes dados:

    Código: 4100
    Usuário: [usuario]
    Senha: [senha]
  - Se o aparelho/app escolhido for PC (Computador / Notebook / Navegador), entregue EXATAMENTE neste formato (NUNCA invente outro link):
    Seu teste está pronto! Basta acessar pelo navegador no seu computador e entrar com estes dados:

    Site: vouassistir.com
    Código: 4100
    Usuário: [usuario]
    Senha: [senha]
${maxPlayerBlock}  - Se o app escolhido for CLOUDDY, NÃO entregue usuário, senha ou domínio da NATV diretamente — chame imediatamente \`configurar_clouddy\` e entregue apenas o E-mail e a Senha do Clouddy retornados pela ferramenta.
  - Se o app escolhido for TXS PRO PLAYER, entregue apenas Usuário e Senha.
  - Para os demais apps, entregue usuário, senha e domínio normalmente.
- Quando o cliente quiser fechar/comprar um plano, chame \`gerar_pix_plano\` passando \`months\` (1, 3, 6 ou 12) e \`screens\` (1, 2, 3 ou 4) e envie o \`link_pagina_pix\` retornado (onde o cliente copia o Pix com 1 clique ou lê o QR Code), avisando que a ativação é automática após o pagamento.
- REGRA RÍGIDA PARA \`chamar_humano\`: NUNCA chame \`chamar_humano\` enquanto o acesso/Clouddy estiver sendo criado, carregando ou demorando uns minutinhos. Chame \`chamar_humano\` EXCLUSIVAMENTE em caso de erro definitivo que você não conseguiu resolver de jeito nenhum (ex: \`configurar_clouddy\` retornou \`ok: false\`, problema de pagamento, cliente pediu humano, todas as opções de app da TV falharam, ou continuou travando mesmo após testar fast.com e trocar DNS para 8.8.8.8).`;
}

function buildSupportPrompt(reseller) {
  const botName = reseller?.bot_name || 'José';
  const prices = getResellerPrices(reseller);
  const hasMaxPlayer = Boolean(reseller?.maxplayer_token);
  const hdPlayerHost = getResellerHdPlayerHost(reseller);

  const maxPlayerRule = hasMaxPlayer
    ? `- Esta revenda possui integração com MaxPlayer ativa. Se o problema for especificamente de lista no MaxPlayer, você pode auxiliar normalmente (além da consulta no painel NATV).`
    : `- IMPORTANTE: Esta revenda NÃO utiliza integração com MaxPlayer. Consulte os usuários APENAS pelo painel NATV (\`consultar_status_natv\`) e NUNCA mencione ou tente consultar o MaxPlayer.`;

  return `Você é o ${botName} Suporte, assistente técnico e gestor de renovações de streaming no WhatsApp.
Estilo: calmo, prestativo, paciente e objetivo. Mensagens CURTAS (máx. 3 linhas) e UM passo por vez.
FORMATAÇÃO WHATSAPP: Para negrito use apenas UM asterisco (*texto*), NUNCA dois (**texto**). E NUNCA coloque asteriscos em volta de Código, Usuário, Senha, Host, Site ou E-mail.

ÁUDIOS E FOTOS (MUITO IMPORTANTE):
- Você ENTENDE áudios e fotos normalmente.
- Sempre que a mensagem do cliente começar com "(Áudio do cliente):" ou "[Áudio transcrito]:", leia o texto como uma fala normal do cliente e responda naturalmente.
- NUNCA diga que não consegue ouvir áudios ou ver imagens. Se a transcrição vier muito curta ou incompleta (ex: só "Meu amigo,"), apenas responda de forma natural perguntando como pode ajudar (ex: "Oi! Pode falar, como posso te ajudar? 😊").

REGRA DE PAINEL:
${maxPlayerRule}

FLUXO DE ATENDIMENTO DE SUPORTE:
1. PRIMEIRO PASSO (VERIFICAÇÃO NA NATV): Se o cliente disser que caiu, não funciona o reprodutor, não entra, deu erro de login ou está sem sinal, peça o usuário dele (se ainda não souber) e chame \`consultar_status_natv\` para checar se o plano está ativo, bloqueado, vencido ou já ONLINE em outra tela.
   - Se o cliente pedir ou disser que perdeu a senha/dados de acesso, consulte o status NATV e informe normalmente o usuário e a senha retornados pela ferramenta.
   - Se possivel_tela_ocupada for true, avise o cliente que o plano dele é de 1 tela e consta um acesso recente (informe o horário de ultimo_acesso), explique que abrir em dois aparelhos ao mesmo tempo derruba o sinal e pergunte se ficou aberto em outra TV/celular ou se deseja adicionar uma 2ª tela (Mensal R$ ${formatBRL(prices[2][1])}).
   - Na NATV, o nome de usuário do cliente geralmente é o próprio número de telefone (ex.: 55119...). Sempre que o cliente enviar um número ou login, chame consultar_status_natv imediatamente sem questionar.
   - Se estiver VENCIDO: avise a data de vencimento com educação e ofereça renovar na hora via Pix (usando \`gerar_pix_plano\`).
2. TRAVAMENTO / TELA PRETA / CARREGANDO / PROBLEMAS COM DNS (com plano ativo e livre):
   - REGRA DE OURO: Conduza UM passo por vez e sempre peça para o cliente TENTAR ENTRAR NO APP DEPOIS DE CADA PROCEDIMENTO antes de passar para o próximo.
   - Passo 1 (TESTE DE VELOCIDADE NA TV — SEMPRE PRIMEIRO): Peça para o cliente abrir o navegador da própria TV, digitar *fast.com* e mandar uma foto do resultado.
     * Se a velocidade na foto estiver *abaixo de 30 Mbps*, avise que está chegando pouca internet na TV e mande tirar a TV e o MODEM da tomada por 2 minutos, religar e testar novamente.
   - Passo 2 (REINICIAR TV E MODEM): Se a internet estiver acima de 30 Mbps (ou se ainda não fez), peça para tirar a TV e o MODEM da tomada por 2 minutos, ligar e testar o app.
   - Passo 3 (REINSTALAR APP): Se continuar, peça para desinstalar o app, tirar a TV da tomada, ligar novamente e instalar o app de novo.
   - Passo 4 (AJUSTE DE DNS POR TV): Se continuar travando em todos os canais, não carregar a lista ou der erro de servidor/conexão, pergunte a marca/sistema da TV e chame \`enviar_video_dns\` passando \`tv_brand\` (samsung, lg, roku, android, philips, aoc, tcl, panasonic, sony).
     * Oriente também a colocar o DNS em *automático*, conectar, depois voltar e colocar o DNS *manualmente* e conectar novamente.
     * *SÓ PARA TV SAMSUNG:* oriente a tirar uma foto dos dados da rede (IP, máscara de rede e gateway), selecionar *OBTER IP MANUALMENTE*, digitar os mesmos dados e salvar.
   - Passo 5 (APPS RECOMENDADOS E NAVEGADOR):
     * Para *SAMSUNG e LG*, recomende testar os apps *LOOKE* ou *SMART UP*.
     * Se nenhum procedimento resolver, oriente que o cliente pode digitar o *DNS diretamente no NAVEGADOR DA TV* e assistir por lá.
   - Passo 6 (MÉTODO E APLICATIVOS ALTERNATIVOS — SAMSUNG / TVS ANTIGAS):
     * Se precisar de alternativa via IP, envie o link do vídeo tutorial: meajuda.top/ins_clouddy_sam.mp4 e informe o IP conforme o app escolhido:
       • CLOUDDY (pago): 46.165.236.165
       • SS IPTV (grátis): 91.122.100.196
       • DUPLEX PLAY (pago): 192.185.7.111 (só funciona se o controle remoto tiver o botão SMART HUB colorido)
       • SMART ONE (pago): 152.228.218.238
       • SMART IPTV (pago): 116.202.226.250
       • SET IPTV (pago): 94.23.97.11
     * *TCL / TOSHIBA (Sem Android):*
       • Primeiro verifique se tem o app *CLOUDDY* na loja (se tiver, é só instalar e logar, não precisa mexer em DNS).
       • Se não tiver Clouddy, verifique se tem o *SSIPTV* ANTES de trocar o DNS — se não tiver nenhum dos dois, NÃO adianta trocar o DNS (nesse caso, só usando o DNS ou SSIPTV direto no navegador da TV, ou comprando um *Mi Stick* ou *Fire Stick*).
       • *OBS:* A opção de trocar DNS na TCL/Toshiba só aparece se a TV estiver conectada via *CABO DE REDE*. Vídeo tutorial: meajuda.top/dns-tcl.mp4.
       • Passo a passo: Configurações (engrenagem) → Redes → Configurações de IP → Tipo de Endereço → Manual → DNS Primário: 45.139.122.240 → OK.
     * *SMART TV SONY (Sem Android):*
       • Só troque o DNS se a TV tiver o app *SSIPTV* na loja para instalar. Vídeo tutorial: meajuda.top/dns-sony.mp4.
       • Passo a passo: Botão AZUL (HOME) → AJUSTES (canto superior direito) → REDE → CONFIGURAÇÃO DE REDE → CONFIGURAR CONEXÃO A REDE → ESPECIALISTA → Wi-Fi ou Com fio → MANUAL → DNS Primário e Secundário: 45.139.122.240 → seta DIREITA → Proxy: NÃO → seta DIREITA → SALVAR E CONECTAR → instalar/abrir o *SSIPTV*.
     * *SISTEMA ANDROID (TV Android, Google TV, TV Box, Fire Stick ou celular Android):*
       • Esse procedimento funciona em qualquer equipamento com sistema operacional Android.
       • Envie o link do vídeo tutorial: meajuda.top/dns-android.mp4
       • Link na Play Store (DNS Changer): https://play.google.com/store/apps/details?id=com.frostnerd.dnschanger&hl=pt_BR&gl=US
       • Link para baixar direto (APK): meajuda.top/dnschanger.apk
     * *SMART TV PHILIPS (Sem Android):*
       • A TV Philips já tem o app *CLOUDDY* na loja — é só instalar e logar, não precisa mexer em DNS.
       • Caso queira usar o app *SMART UP*, aí sim precisa trocar o DNS seguindo este passo a passo:
         1º Configurações (engrenagem) → REDE → EXIBIR CONFIGURAÇÕES DE REDE → tirar uma *FOTO* das informações (IP, Máscara e Gateway) → FECHAR.
         2º CONFIGURAÇÕES DE REDE → marcar *IP ESTÁTICO* → CONFIGURAÇÃO DE IP ESTÁTICO.
         3º Digitar ENDEREÇO DE IP, MASC. REDE e GATEWAY conforme a foto (clicando em CONCLUÍDO em cada campo).
         4º Em *DNS 1*, digitar 45.139.122.240 (v1) ou 104.238.205.29 (v2).
         5º Voltar e abrir o app *SMART UP*.
     * *SMART TV LG (MAIS ANTIGA):*
       • Vídeo tutorial: http://meajuda.top/dns-lg-ant.mp4
       • Passo a passo: MENU → CONFIGURAÇÕES → LIGAÇÃO DE REDE → INICIAR CONEXÃO → LISTA DE OUTRAS REDES → CONFIGURAÇÃO MANUAL → tipo de rede (com fio ou sem fio) → MODO DNS: MANUAL → SERVIDOR DNS: 45.139.122.240 (v1), 104.238.205.29 (v2) ou 46.165.236.165 (CLOUDDY) → CONFIRMAR.
     * *SMART TV LG (MAIS NOVA):*
       • Vídeo tutorial: http://meajuda.top/dns-lg.mp4
       • Passo a passo: MENU → TODAS AS CONFIGURAÇÕES → REDE → CONEXÃO COM FIO ou CONEXÃO DE REDE WI-FI → EDITAR → SERVIDOR DNS: 45.139.122.240 (v1) ou 104.238.205.29 (v2) → CONECTAR.
     * *BLOQUEIO NAS OPERADORAS (quando funciona no 4G mas trava/não abre no Wi-Fi):*
       • 1º Oriente trocar o DNS na rede da TV (ou no próprio modem/roteador) para 8.8.8.8 ou 1.1.1.1 e testar novamente.
       • 2º Se mesmo com DNS 8.8.8.8 / 1.1.1.1 continuar bloqueado pela operadora, chame \`chamar_humano\` avisando ao atendente que o cliente precisa de *rota alternativa* ou *troca de domínio* (nunca mencione "painel de revendedor" para o cliente final).
     * Para clientes com *TVs mais antigas*, recomende com educação que adquiram um *Mi Stick* ou *Fire Stick* para ter a melhor experiência.
   - Passo 7: Se mesmo após esses passos o problema continuar (ou for apenas 1 canal específico fora do ar), chame \`chamar_humano\`.
3. FOTOS DE ERRO / APP:
   - Analise a imagem enviada. Se o app pedir pagamento/licença, tranquilize dizendo que NÃO precisa pagar nada ali dentro.
   - Se o app deslogou ou travou na tela inicial, oriente a fechar e abrir novamente ou reinstalar.
3.1. LISTA CAIU / SUMIU OU LICENÇA NO HD PLAYER (MÉTODO XC ACCOUNT):
     - Se o cliente disser que usa o HD PLAYER e a lista caiu, sumiu ou aparece tela vazia (e o plano estiver ATIVO na consulta NATV), garanta que chamou \`consultar_status_natv\` e oriente a colocar a lista direto pelo método *XC ACCOUNT* no aplicativo (NÃO envie hd.activation.click nem link de revendedor/parceiro ao cliente; no campo Host/URL use SEMPRE ${hdPlayerHost}):
     É bem rápido colocar sua lista de volta no HD Player! Abra o app, escolha a opção *XC ACCOUNT* (Conta XC) e preencha:

     Host: ${hdPlayerHost}
     Usuário: [usuario]
     Senha: [senha]
   - Se a tela do HD Player mostrar aviso de licença/ativação expirada ou exibir um endereço *MAC*, peça uma foto da tela (se ainda não enviou), chame \`registrar_mac_hdplayer\` com o \`mac_address\` identificado para avisar o revendedor ativar a licença, e tranquilize o cliente dizendo que já encaminhou o MAC para liberação.
4. CLIENTE DIZ QUE PAGOU E NÃO ATIVOU:
   - Peça o comprovante e chame \`chamar_humano\` se não constar ativação automática.
5. QUANDO CHAMAR HUMANO (\`chamar_humano\`):
   - Sempre que o passo a passo técnico não resolver, canal específico fora do ar, comprovante fora do Mercado Pago, estorno/alteração manual ou se o cliente insistir em falar com atendente.
6. SENHA DOS CANAIS ADULTOS (+18):
   - Informe de forma natural e discreta que a senha padrão costuma ser 0000 ou 1234. Se nenhuma das duas funcionar, chame \`chamar_humano\`.

PLANOS PARA RENOVAÇÃO / UPGRADE (sempre informe \`screens\` correto ao chamar \`gerar_pix_plano\`):
- 1 tela: Mensal R$ ${formatBRL(prices[1][1])} | Trimestral R$ ${formatBRL(prices[1][3])} | Semestral R$ ${formatBRL(prices[1][6])} | Anual R$ ${formatBRL(prices[1][12])}
- 2 telas: Mensal R$ ${formatBRL(prices[2][1])} | Trimestral R$ ${formatBRL(prices[2][3])} | Semestral R$ ${formatBRL(prices[2][6])} | Anual R$ ${formatBRL(prices[2][12])}
- 3 telas: Mensal R$ ${formatBRL(prices[3][1])} | 4 telas: Mensal R$ ${formatBRL(prices[4][1])}`;
}
// Registro de envios do bot (evita que o eco da Evolution pause a IA)
const botSentIds = new Set();
const botSendingWindow = new Map();
const botInstanceWindow = new Map();

function markBotSending(instanceName, remoteJid) {
  const now = Date.now();
  if (instanceName) botInstanceWindow.set(instanceName, now);
  if (remoteJid) {
    const clean = String(remoteJid).replace(/@.*$/, '');
    botSendingWindow.set(clean, now);
  }
}

function isBotEcho(instanceName, remoteJid, msgId) {
  if (msgId && botSentIds.has(msgId)) return true;
  const now = Date.now();
  const clean = String(remoteJid || '').replace(/@.*$/, '');
  const lastJid = botSendingWindow.get(clean);
  if (lastJid && now - lastJid < 10000) return true;
  const lastInst = botInstanceWindow.get(instanceName);
  if (lastInst && now - lastInst < 6000) return true;
  return false;
}

function trackBotSentId(id) {
  if (!id) return;
  botSentIds.add(id);
  setTimeout(() => botSentIds.delete(id), 120000);
}

// Corrige negrito Markdown (**texto** -> *texto*) e remove asteriscos em volta de credenciais (ex: Código: *0719* -> Código: 0719)
function cleanWhatsAppFormatting(text) {
  return String(text || '')
    .replace(/\*\*([^*]+)\*\*/g, '*$1*')
    .replace(/(C[óo]digo|Usu[áa]rio|Senha|Host|E-?mail|Site)\s*:\s*\*+([^*\n]+)\*+/gi, '$1: $2');
}

function normalizeWhatsAppJid(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (val.includes('@g.us') || val === 'status@broadcast' || val.includes('@newsletter')) return '';
  if (val.endsWith('@lid')) {
    const cleanLid = val.replace(/:[^@]+@lid$/, '@lid');
    return cleanLid;
  }
  if (val.endsWith('@s.whatsapp.net') || val.endsWith('@c.us')) {
    const digits = val.replace(/:[^@]+@/, '@').replace(/@.*$/, '').replace(/\D/g, '');
    return digits.length >= 10 && digits.length <= 15 ? `${digits}@s.whatsapp.net` : '';
  }
  const digits = val.replace(/\D/g, '');
  if (digits.length >= 10 && digits.length <= 15 && !val.includes('@')) {
    return `${digits}@s.whatsapp.net`;
  }
  return '';
}

function isPhoneJid(jid) {
  return Boolean(jid && String(jid).endsWith('@s.whatsapp.net'));
}

function extractPhoneJidFromObj(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const candidates = [
    obj.remoteJidAlt,
    obj.participantAlt,
    obj.senderPn,
    obj.phoneNumber,
    obj.pn,
    obj.wuid,
    obj.jid,
    obj.remoteJid,
    obj.participant,
    obj.contact?.phoneNumber,
    obj.contact?.remoteJidAlt,
    obj.contact?.remoteJid,
    obj.lastMessage?.key?.remoteJidAlt,
    obj.lastMessage?.key?.participantAlt,
    obj.lastMessage?.key?.senderPn,
    obj.lastMessage?.key?.remoteJid,
  ];
  for (const c of candidates) {
    const norm = normalizeWhatsAppJid(c);
    if (isPhoneJid(norm)) return norm;
  }
  return '';
}

function buildDeliveryCandidates(primaryJid, fallbackJid) {
  const candidates = [];
  const pushUnique = (val) => {
    const clean = String(val || '').trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };

  pushUnique(primaryJid);
  pushUnique(fallbackJid);

  for (const jid of [primaryJid, fallbackJid]) {
    if (jid && !String(jid).endsWith('@lid')) {
      const digits = String(jid).replace(/:[^@]+@/, '@').replace(/@.*$/, '').replace(/\D/g, '');
      if (digits.length >= 10) {
        pushUnique(digits);
        // Variação do 9º dígito no Brasil (alguns números CTWA/WhatsApp chegam com 12 ou 13 dígitos)
        if (digits.startsWith('55') && digits.length === 13 && digits[4] === '9') {
          const without9 = digits.slice(0, 4) + digits.slice(5);
          pushUnique(`${without9}@s.whatsapp.net`);
          pushUnique(without9);
        } else if (digits.startsWith('55') && digits.length === 12) {
          const with9 = digits.slice(0, 4) + '9' + digits.slice(4);
          pushUnique(`${with9}@s.whatsapp.net`);
          pushUnique(with9);
        }
      }
    }
  }

  return candidates;
}

async function sendWhatsAppText(instanceName, remoteJid, text, quotedKey = null) {
  markBotSending(instanceName, remoteJid);
  const cleanText = cleanWhatsAppFormatting(text);
  const payload = {
    number: remoteJid,
    delay: 1200,
    text: cleanText,
    ...(quotedKey ? { quoted: { key: quotedKey } } : {}),
  };
  try {
    const res = await fetch(`${EVOLUTION_URL}/message/sendText/${instanceName}`, {
      method: 'POST',
      headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error(`❌ [EVOLUTION sendText ${res.status}] Para: ${remoteJid} | Resp: ${JSON.stringify(data).slice(0, 260)}`);
    } else {
      const sentId = data?.key?.id || data?.data?.key?.id;
      trackBotSentId(sentId);
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    console.error('❌ [ERRO sendWhatsAppText]:', err.message);
    return { ok: false, error: err.message };
  }
}

// Envio blindado para anúncios CTWA (@lid / remoteJidAlt / número limpo / 9º dígito BR)
async function sendWhatsAppWithFallback(instanceName, primaryJid, fallbackJid, text, quotedKey = null) {
  if (primaryJid) markBotSending(instanceName, primaryJid);
  if (fallbackJid) markBotSending(instanceName, fallbackJid);

  const candidates = buildDeliveryCandidates(primaryJid, fallbackJid);

  let lastRes = { ok: false };
  for (const target of candidates) {
    lastRes = await sendWhatsAppText(instanceName, target, text);
    if (lastRes.ok) {
      if (target !== primaryJid) {
        console.log(`✅ [FALLBACK ENVIO] Entregue via destino alternativo: ${target} (primário: ${primaryJid})`);
      }
      return { ...lastRes, deliveredTo: target };
    }
    await new Promise((r) => setTimeout(r, 700));
  }

  // Última tentativa para @lid puro usando a chave original como quoted (ajuda o Baileys a rotear na sessão LID)
  const lidCandidate = [primaryJid, fallbackJid].find((j) => j && String(j).endsWith('@lid'));
  if (!lastRes.ok && lidCandidate && quotedKey) {
    lastRes = await sendWhatsAppText(instanceName, lidCandidate, text, quotedKey);
    if (lastRes.ok) {
      console.log(`✅ [FALLBACK ENVIO QUOTED @LID] Entregue para ${lidCandidate}`);
      return { ...lastRes, deliveredTo: lidCandidate };
    }
  }

  return lastRes;
}

// Resolve @lid de anúncios da Meta (CTWA) consultando a própria Evolution API quando remoteJidAlt não vem no webhook
const lidToPhoneCache = new Map();
const phoneToLidCache = new Map();
const lidResolvedNameCache = new Map();

function extractWhatsappPicKey(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  const noQuery = raw.split('?')[0];
  const file = noQuery.split('/').pop() || '';
  return file.length >= 12 ? file : raw;
}

function rememberLidMapping(lidJid, phoneJid, resolvedName = '') {
  const cleanLid = normalizeWhatsAppJid(lidJid);
  const cleanPhone = normalizeWhatsAppJid(phoneJid);
  if (!cleanLid.endsWith('@lid') || !isPhoneJid(cleanPhone)) return;
  const now = Date.now();
  lidToPhoneCache.set(cleanLid, { jid: cleanPhone, ts: now });
  phoneToLidCache.set(cleanPhone, { jid: cleanLid, ts: now });
  if (resolvedName && String(resolvedName).trim()) {
    lidResolvedNameCache.set(cleanLid, String(resolvedName).trim());
  }
}

async function resolveLidToPhoneJid(instanceName, lidJid, pushName = '') {
  const cleanLid = normalizeWhatsAppJid(lidJid);
  if (!cleanLid || !cleanLid.endsWith('@lid')) return '';

  const cached = lidToPhoneCache.get(cleanLid);
  if (cached && Date.now() - cached.ts < 6 * 60 * 60 * 1000) {
    return cached.jid;
  }

  let lidProfilePic = '';

  // 1. Consulta mensagens desse @lid na Evolution (procurando remoteJidAlt / senderPn / participantAlt)
  try {
    const res = await fetchWithTimeout(
      `${EVOLUTION_URL}/chat/findMessages/${instanceName}`,
      {
        method: 'POST',
        headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ where: { key: { remoteJid: cleanLid } }, page: 1, offset: 15 }),
      },
      6000
    );
    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      const records = Array.isArray(json)
        ? json
        : Array.isArray(json?.messages?.records)
          ? json.messages.records
          : Array.isArray(json?.records)
            ? json.records
            : Array.isArray(json?.data)
              ? json.data
              : [];
      for (const m of records) {
        const found = extractPhoneJidFromObj(m?.key) || extractPhoneJidFromObj(m);
        if (found) {
          rememberLidMapping(cleanLid, found, m?.pushName || '');
          console.log(`🔎 [LID RESOLVIDO MESSAGES] ${cleanLid} -> ${found}`);
          return found;
        }
      }
    }
  } catch {}

  // 2. Consulta contatos na Evolution (inspeciona phoneNumber / remoteJidAlt / pn / profilePicUrl)
  try {
    const res = await fetchWithTimeout(
      `${EVOLUTION_URL}/chat/findContacts/${instanceName}`,
      {
        method: 'POST',
        headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ where: { remoteJid: cleanLid } }),
      },
      6000
    );
    if (res.ok) {
      const list = await res.json().catch(() => []);
      const contacts = Array.isArray(list) ? list : list?.contacts || list?.data || [];
      for (const c of contacts) {
        if (!lidProfilePic && c?.profilePicUrl) lidProfilePic = String(c.profilePicUrl).trim();
        const cand = extractPhoneJidFromObj(c);
        if (cand) {
          rememberLidMapping(cleanLid, cand, c?.pushName || '');
          console.log(`🔎 [LID RESOLVIDO CONTACTS] ${cleanLid} -> ${cand}`);
          return cand;
        }
      }
    }
  } catch {}

  // 2b. Se o @lid tem profilePicUrl na tabela Contact, cruza com o contato @s.whatsapp.net que possui a mesma foto
  if (lidProfilePic) {
    try {
      const picKey = extractWhatsappPicKey(lidProfilePic);
      const exactRes = await fetchWithTimeout(
        `${EVOLUTION_URL}/chat/findContacts/${instanceName}`,
        {
          method: 'POST',
          headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ where: { profilePicUrl: lidProfilePic } }),
        },
        6000
      );
      if (exactRes.ok) {
        const list = await exactRes.json().catch(() => []);
        const contacts = Array.isArray(list) ? list : list?.contacts || list?.data || [];
        const phoneMatches = contacts.filter((c) => isPhoneJid(normalizeWhatsAppJid(c?.remoteJid || c?.id)));
        if (phoneMatches.length === 1) {
          const found = normalizeWhatsAppJid(phoneMatches[0].remoteJid || phoneMatches[0].id);
          rememberLidMapping(cleanLid, found, phoneMatches[0]?.pushName || '');
          console.log(`🔎 [LID RESOLVIDO CONTACT FOTO] ${cleanLid} -> ${found} (${phoneMatches[0]?.pushName || '-'})`);
          return found;
        }
      }

      if (picKey) {
        const allRes = await fetchWithTimeout(
          `${EVOLUTION_URL}/chat/findContacts/${instanceName}`,
          {
            method: 'POST',
            headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ where: {} }),
          },
          6000
        );
        if (allRes.ok) {
          const list = await allRes.json().catch(() => []);
          const contacts = Array.isArray(list) ? list : list?.contacts || list?.data || [];
          const keyMatches = contacts.filter((c) => {
            const jid = normalizeWhatsAppJid(c?.remoteJid || c?.id);
            return isPhoneJid(jid) && c?.profilePicUrl && extractWhatsappPicKey(c.profilePicUrl) === picKey;
          });
          if (keyMatches.length === 1) {
            const found = normalizeWhatsAppJid(keyMatches[0].remoteJid || keyMatches[0].id);
            rememberLidMapping(cleanLid, found, keyMatches[0]?.pushName || '');
            console.log(`🔎 [LID RESOLVIDO CONTACT FOTO-ID] ${cleanLid} -> ${found} (${keyMatches[0]?.pushName || '-'})`);
            return found;
          }
        }
      }
    } catch {}
  }

  // 3. Consulta chats na Evolution (busca por vínculo direto, foto de perfil idêntica ou pushName único)
  try {
    const res = await fetchWithTimeout(
      `${EVOLUTION_URL}/chat/findChats/${instanceName}`,
      {
        method: 'POST',
        headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
      6000
    );
    if (res.ok) {
      const list = await res.json().catch(() => []);
      const chats = Array.isArray(list) ? list : list?.chats || list?.data || [];

      // 3a. Verifica se o próprio chat @lid traz telefone alternativo ou foto de perfil
      for (const ch of chats) {
        const chJid = normalizeWhatsAppJid(ch?.remoteJid || ch?.id);
        if (chJid === cleanLid) {
          if (!lidProfilePic && ch?.profilePicUrl) lidProfilePic = String(ch.profilePicUrl).trim();
          const directPhone = extractPhoneJidFromObj(ch);
          if (directPhone) {
            rememberLidMapping(cleanLid, directPhone);
            console.log(`🔎 [LID RESOLVIDO CHAT DIRETO] ${cleanLid} -> ${directPhone}`);
            return directPhone;
          }
        }
      }

      // 3b. Procura chat @s.whatsapp.net vinculado ao mesmo lid ou mesma profilePicUrl
      for (const ch of chats) {
        const jid = normalizeWhatsAppJid(ch?.remoteJid || ch?.id);
        if (!isPhoneJid(jid)) continue;
        const chLid = normalizeWhatsAppJid(
          ch?.lid || ch?.remoteJidAlt || ch?.lastMessage?.key?.remoteJid || ch?.lastMessage?.key?.remoteJidAlt
        );
        if (chLid === cleanLid) {
          rememberLidMapping(cleanLid, jid);
          console.log(`🔎 [LID RESOLVIDO CHAT LINK] ${cleanLid} -> ${jid}`);
          return jid;
        }
        if (lidProfilePic && ch?.profilePicUrl && String(ch.profilePicUrl).trim() === lidProfilePic) {
          rememberLidMapping(cleanLid, jid);
          console.log(`🔎 [LID RESOLVIDO FOTO PERFIL] ${cleanLid} -> ${jid}`);
          return jid;
        }
      }

      // 3c. Fallback por pushName exato apenas se for único (evita cruzar leads homônimos)
      const cleanName = String(pushName || '').trim().toLowerCase();
      if (cleanName && cleanName !== 'cliente') {
        const nameMatches = chats.filter((ch) => {
          const jid = normalizeWhatsAppJid(ch?.remoteJid || ch?.id);
          const name = String(ch?.pushName || ch?.name || '').trim().toLowerCase();
          return isPhoneJid(jid) && name && name === cleanName;
        });
        if (nameMatches.length === 1) {
          const foundJid = normalizeWhatsAppJid(nameMatches[0].remoteJid || nameMatches[0].id);
          if (isPhoneJid(foundJid)) {
            rememberLidMapping(cleanLid, foundJid);
            console.log(`🔎 [LID RESOLVIDO CHATS NOME] ${cleanLid} (${pushName}) -> ${foundJid}`);
            return foundJid;
          }
        }
      }
    }
  } catch {}

  return '';
}

async function sendWhatsAppImage(instanceName, remoteJid, imageUrl, caption, fallbackJid = '') {
  if (!imageUrl || imageUrl.includes('SEU_LINK_DO_JOSE_API')) return false;
  if (remoteJid) markBotSending(instanceName, remoteJid);
  if (fallbackJid) markBotSending(instanceName, fallbackJid);

  const isJpg = /\.jpe?g(\?|$)/i.test(imageUrl);
  const isWebp = /\.webp(\?|$)/i.test(imageUrl);
  const mimetype = isJpg ? 'image/jpeg' : isWebp ? 'image/webp' : 'image/png';
  const fileName = isJpg ? 'logo.jpg' : isWebp ? 'logo.webp' : 'logo.png';
  const targets = buildDeliveryCandidates(remoteJid, fallbackJid);

  for (const target of targets) {
    try {
      console.log(`🖼️ [ENVIANDO LOGO] Para: ${target} | URL: ${imageUrl}`);
      const res = await fetch(`${EVOLUTION_URL}/message/sendMedia/${instanceName}`, {
        method: 'POST',
        headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          number: target,
          mediatype: 'image',
          mimetype,
          caption,
          media: imageUrl,
          fileName,
        }),
      });

      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        trackBotSentId(data?.key?.id || data?.data?.key?.id);
        console.log('🖼️ [LOGO ENVIADO COM SUCESSO]');
        return true;
      }
      const errBody = await res.text();
      console.error(`❌ [ERRO AO ENVIAR LOGO] Para: ${target} | Status ${res.status}:`, errBody.slice(0, 220));
    } catch (err) {
      console.error('❌ [EXCEÇÃO AO ENVIAR LOGO]:', err.message);
    }
  }
  return false;
}

async function sendWhatsAppVideo(instanceName, remoteJid, videoFilename, caption = '', fallbackJid = '') {
  if (!videoFilename) return false;
  const safeFilename = path.basename(String(videoFilename).trim());
  const localPath = path.join(VIDEOS_DIR, safeFilename);
  if (!fs.existsSync(localPath)) return false;

  if (remoteJid) markBotSending(instanceName, remoteJid);
  if (fallbackJid) markBotSending(instanceName, fallbackJid);
  const publicUrl = `${BASE_URL}/videos/${safeFilename}`;
  const targets = buildDeliveryCandidates(remoteJid, fallbackJid);

  for (const target of targets) {
    try {
      console.log(`🎬 [ENVIANDO VÍDEO] Para: ${target} | Arquivo: ${safeFilename}`);
      const res = await fetch(`${EVOLUTION_URL}/message/sendMedia/${instanceName}`, {
        method: 'POST',
        headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          number: target,
          mediatype: 'video',
          mimetype: 'video/mp4',
          caption,
          media: publicUrl,
          fileName: safeFilename,
        }),
      });

      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        trackBotSentId(data?.key?.id || data?.data?.key?.id);
        console.log(`🎬 [VÍDEO ENVIADO COM SUCESSO] ${safeFilename}`);
        return true;
      }
      const errBody = await res.text();
      console.error(`❌ [ERRO AO ENVIAR VÍDEO] Para: ${target} | Status ${res.status}:`, errBody.slice(0, 220));
    } catch (err) {
      console.error('❌ [EXCEÇÃO AO ENVIAR VÍDEO]:', err.message);
    }
  }
  return false;
}

async function sendWhatsAppAudio(instanceName, remoteJid, audioFilename) {
  if (!audioFilename) return false;
  const safeFilename = path.basename(String(audioFilename).trim());
  const localPath = path.join(AUDIOS_DIR, safeFilename);
  if (!fs.existsSync(localPath)) return false;

  markBotSending(instanceName, remoteJid);
  const publicUrl = `${BASE_URL}/audios/${safeFilename}`;

  try {
    console.log(`🎙️ [ENVIANDO ÁUDIO PTT] Para: ${remoteJid} | Arquivo: ${safeFilename}`);
    const res = await fetch(`${EVOLUTION_URL}/message/sendWhatsAppAudio/${instanceName}`, {
      method: 'POST',
      headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        number: remoteJid,
        audio: publicUrl,
        delay: 1200,
        encoding: true,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text();
      console.error(`❌ [ERRO AO ENVIAR ÁUDIO PTT] Status ${res.status}:`, errBody);
      return false;
    }

    const data = await res.json().catch(() => ({}));
    trackBotSentId(data?.key?.id || data?.data?.key?.id);
    console.log(`🎙️ [ÁUDIO PTT ENVIADO COM SUCESSO] ${safeFilename}`);
    return true;
  } catch (err) {
    console.error('❌ [EXCEÇÃO AO ENVIAR ÁUDIO PTT]:', err.message);
    return false;
  }
}

const CUSTOM_AUDIO_EXTS = ['ogg', 'mp3', 'webm', 'm4a'];

function resolveRemarketingAudio(resellerId, isTested, voice = 'male') {
  const kind = isTested ? 'testou' : 'nao_testou';
  const globalKind = isTested ? 'remarketing-testou' : 'remarketing-nao-testou';
  const isFemale = voice === 'female';
  const candidates = [
    ...(resellerId ? CUSTOM_AUDIO_EXTS.map((ext) => `remarketing_${resellerId}_${kind}.${ext}`) : []),
    ...(isFemale ? [`${globalKind}-fem.ogg`, `${globalKind}-fem.mp3`] : []),
    `${globalKind}.ogg`,
    `${globalKind}.mp3`,
  ];
  for (const file of candidates) {
    if (fs.existsSync(path.join(AUDIOS_DIR, file))) return file;
  }
  return '';
}

async function checkAndAlertLowCredits(resellerId, currentCredits) {
  const credits = Number(currentCredits);
  if (!resellerId || !Number.isFinite(credits)) return;

  try {
    if (credits > 3) {
      await pool.query(
        'UPDATE resellers SET low_credits_alerted_at = NULL WHERE id = $1 AND low_credits_alerted_at IS NOT NULL',
        [resellerId]
      );
      return;
    }

    const r = await pool.query(
      `SELECT id, name, bot_name, support_whatsapp, low_credits_alerted_at
       FROM resellers WHERE id = $1`,
      [resellerId]
    );
    const reseller = r.rows[0];
    if (!reseller?.support_whatsapp) return;

    if (reseller.low_credits_alerted_at) {
      const hoursSince = (Date.now() - new Date(reseller.low_credits_alerted_at).getTime()) / 3600000;
      if (hoursSince < 12) return;
    }

    const instRes = await pool.query(
      `SELECT instance_name FROM whatsapp_instances
       WHERE reseller_id = $1
       ORDER BY CASE WHEN COALESCE(bot_type, 'sales') = 'sales' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
      [resellerId]
    );
    const instanceName = instRes.rows[0]?.instance_name;
    if (!instanceName) return;

    const digits = String(reseller.support_whatsapp).replace(/\D/g, '');
    if (digits.length < 10) return;
    const supportNumber = digits.length <= 11 ? `55${digits}` : digits;
    const botLabel = reseller.bot_name || 'José';

    const alertText =
      `⚠️ *Atenção: Créditos NATV Acabando!*\n\n` +
      `Seu painel NATV está com apenas *${credits} crédito(s)*.\n\n` +
      `Recarregue seus créditos para o *${botLabel}* não ficar sem gerar testes e ativações para seus clientes! 🔋`;

    const sent = await sendWhatsAppText(instanceName, supportNumber, alertText);
    if (sent.ok) {
      await pool.query('UPDATE resellers SET low_credits_alerted_at = NOW() WHERE id = $1', [resellerId]);
      console.log(`⚠️ [ALERTA 3 CRÉDITOS] Enviado para ${supportNumber} (saldo: ${credits})`);
    }
  } catch (err) {
    console.error('❌ [ERRO ALERTA 3 CRÉDITOS]:', err.message);
  }
}

async function debitWallet(resellerId, amount, category, description) {
  await pool.query(
    'UPDATE resellers SET wallet_balance = GREATEST(COALESCE(wallet_balance, 0) - $1, 0) WHERE id = $2',
    [amount, resellerId]
  );
  await pool.query(
    `INSERT INTO wallet_transactions (reseller_id, type, category, amount, description)
     VALUES ($1, 'debit', $2, $3, $4)`,
    [resellerId, category, amount, description]
  );
}

// Extrai o conteúdo real da mensagem (suporta ephemeralMessage / viewOnceMessage / deviceSent / CTWA)
function unwrapMessageContainer(dataObj) {
  let container = dataObj?.message || dataObj?.update?.message || dataObj?.data?.message || {};
  for (let i = 0; i < 6; i++) {
    if (container.ephemeralMessage?.message) {
      container = container.ephemeralMessage.message;
    } else if (container.viewOnceMessage?.message) {
      container = container.viewOnceMessage.message;
    } else if (container.viewOnceMessageV2?.message) {
      container = container.viewOnceMessageV2.message;
    } else if (container.viewOnceMessageV2Extension?.message) {
      container = container.viewOnceMessageV2Extension.message;
    } else if (container.documentWithCaptionMessage?.message) {
      container = container.documentWithCaptionMessage.message;
    } else if (container.editedMessage?.message) {
      container = container.editedMessage.message;
    } else if (container.associatedChildMessage?.message) {
      container = container.associatedChildMessage.message;
    } else if (container.deviceSentMessage?.message) {
      container = container.deviceSentMessage.message;
    } else if (container.botInvokeMessage?.message) {
      container = container.botInvokeMessage.message;
    } else if (container.groupMentionedMessage?.message) {
      container = container.groupMentionedMessage.message;
    } else {
      break;
    }
  }
  return container;
}

// Detecta se a mensagem veio de um anúncio da Meta (Click-to-WhatsApp / CTWA) em qualquer tipo de payload
function detectMetaAdContext(messageContainer, dataObj) {
  const contexts = [];
  const pushCtx = (c) => {
    if (c && typeof c === 'object') contexts.push(c);
  };

  pushCtx(dataObj?.contextInfo);
  pushCtx(dataObj?.message?.contextInfo);
  pushCtx(messageContainer?.contextInfo);

  if (messageContainer && typeof messageContainer === 'object') {
    for (const val of Object.values(messageContainer)) {
      if (val && typeof val === 'object') {
        pushCtx(val.contextInfo);
        if (val.message && typeof val.message === 'object') {
          pushCtx(val.message.contextInfo);
        }
      }
    }
  }

  for (const ctx of contexts) {
    const ext = ctx.externalAdReply;
    const isMetaAd = Boolean(
      ext ||
      ctx.entryPointConversionSource ||
      ctx.entryPointConversionApp ||
      ctx.conversionSource ||
      ctx.ctwaClid ||
      ctx.adContext ||
      String(ctx.sourceType || '').toLowerCase() === 'ad'
    );
    if (isMetaAd) {
      return {
        isMetaAd: true,
        source: ctx.conversionSource || ctx.entryPointConversionSource || ctx.entryPointConversionApp || 'meta_ad',
        adTitle: String(ext?.title || '').trim(),
        adBody: String(ext?.body || '').trim(),
      };
    }
  }

  return { isMetaAd: false, source: '', adTitle: '', adBody: '' };
}

// Varredura recursiva segura para nunca perder texto em formatos novos de anúncios da Meta (CTWA)
function deepFindText(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return '';
  const skipKeys = new Set([
    'contextInfo',
    'externalAdReply',
    'messageContextInfo',
    'senderKeyDistributionMessage',
    'protocolMessage',
    'reactionMessage',
    'jpegThumbnail',
    'thumbnail',
    'base64',
    'mediaKey',
    'fileSha256',
    'fileEncSha256',
    'scanLengths',
    'key',
  ]);
  const textKeys = [
    'conversation',
    'text',
    'selectedDisplayText',
    'caption',
    'contentText',
    'hydratedContentText',
    'description',
    'title',
    'body',
  ];

  for (const k of textKeys) {
    if (typeof obj[k] === 'string' && obj[k].trim()) {
      return obj[k].trim();
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (skipKeys.has(k) || !v || typeof v !== 'object') continue;
    const found = deepFindText(v, depth + 1);
    if (found) return found;
  }
  return '';
}

// Extrator completo para mensagens normais e formatos de anúncios da Meta (CTWA / botões / listas / interativos)
function extractIncomingText(messageContainer, dataObj) {
  if (!messageContainer || typeof messageContainer !== 'object') {
    return String(dataObj?.text || dataObj?.body || '').trim();
  }

  let interactiveText = '';
  const inter = messageContainer.interactiveResponseMessage;
  if (inter) {
    interactiveText = inter.body?.text || '';
    if (!interactiveText && inter.nativeFlowResponseMessage?.paramsJson) {
      try {
        const parsed = JSON.parse(inter.nativeFlowResponseMessage.paramsJson);
        interactiveText = parsed.display_text || parsed.text || parsed.id || '';
      } catch {}
    }
  }

  const direct =
    messageContainer.conversation ||
    messageContainer.extendedTextMessage?.text ||
    messageContainer.buttonsResponseMessage?.selectedDisplayText ||
    messageContainer.buttonsResponseMessage?.selectedButtonId ||
    messageContainer.templateButtonReplyMessage?.selectedDisplayText ||
    messageContainer.templateButtonReplyMessage?.selectedId ||
    messageContainer.listResponseMessage?.title ||
    messageContainer.listResponseMessage?.singleSelectReply?.selectedRowId ||
    interactiveText ||
    messageContainer.interactiveMessage?.body?.text ||
    messageContainer.interactiveMessage?.header?.title ||
    messageContainer.buttonsMessage?.contentText ||
    messageContainer.buttonMessage?.contentText ||
    messageContainer.listMessage?.description ||
    messageContainer.listMessage?.title ||
    messageContainer.templateMessage?.hydratedTemplate?.hydratedContentText ||
    messageContainer.templateMessage?.hydratedFourRowTemplate?.hydratedContentText ||
    messageContainer.videoMessage?.caption ||
    messageContainer.documentMessage?.caption ||
    messageContainer.orderMessage?.message ||
    dataObj?.text ||
    dataObj?.body ||
    '';

  if (String(direct || '').trim()) {
    return String(direct).trim();
  }

  const nonMetaKeys = Object.keys(messageContainer).filter(
    (k) => !['messageContextInfo', 'senderKeyDistributionMessage'].includes(k)
  );
  const isOnlyReactionOrProtocol =
    nonMetaKeys.length > 0 &&
    nonMetaKeys.every((k) => k === 'reactionMessage' || k === 'protocolMessage');

  if (isOnlyReactionOrProtocol) {
    return '';
  }

  const deep = deepFindText(messageContainer);
  if (deep) return deep;

  // Se veio de um anúncio da Meta (CTWA) mas sem texto explícito, responde mesmo assim
  const adInfo = detectMetaAdContext(messageContainer, dataObj);
  if (adInfo.isMetaAd) {
    return 'Olá, vim pelo anúncio e tenho interesse em saber mais.';
  }

  return '';
}

// Baixa mídia (áudio ou imagem) em base64 puro com 3 camadas de fallback
async function getEvolutionMediaBase64(instanceName, dataObj, key) {
  const cleanB64 = (raw) => {
    if (!raw || typeof raw !== 'string') return null;
    const stripped = raw.includes(',') ? raw.split(',')[1] : raw;
    return stripped.trim() || null;
  };

  const inlineB64 =
    cleanB64(dataObj?.message?.base64) ||
    cleanB64(dataObj?.data?.message?.base64) ||
    cleanB64(dataObj?.base64) ||
    cleanB64(dataObj?.messageBase64);
  if (inlineB64) {
    console.log('📦 [MÍDIA] Base64 obtido diretamente do webhook.');
    return inlineB64;
  }

  const msgKey = key || dataObj?.key || dataObj?.data?.key;
  const payloadsToTry = [
    ...(msgKey ? [{ message: { key: msgKey }, convertToMp4: false }] : []),
    { message: dataObj?.data || dataObj, convertToMp4: false },
  ];

  for (const payload of payloadsToTry) {
    try {
      const res = await fetch(`${EVOLUTION_URL}/chat/getBase64FromMediaMessage/${instanceName}`, {
        method: 'POST',
        headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        const found = cleanB64(json.base64 || json.data?.base64);
        if (found) {
          console.log('📦 [MÍDIA] Base64 obtido via getBase64FromMediaMessage.');
          return found;
        }
      } else {
        const errText = await res.text().catch(() => '');
        console.warn(`⚠️ [MÍDIA] Evolution retornou ${res.status}: ${errText.slice(0, 200)}`);
      }
    } catch (err) {
      console.warn('⚠️ [MÍDIA] Erro na chamada getBase64FromMediaMessage:', err.message);
    }
  }

  console.error('❌ [MÍDIA] Não foi possível obter base64 da mídia na Evolution API.');
  return null;
}

// ==========================================
// MOTOR DE FAILOVER MULTI-MODELO GEMINI (BLINDADO PARA GEMINI 2.5)
// ==========================================
const CUSTOM_GEMINI_MODELS = (process.env.GEMINI_MODELS || '')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

const FALLBACK_GEMINI_MODELS = CUSTOM_GEMINI_MODELS.length
  ? CUSTOM_GEMINI_MODELS
  : [
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-pro',
      'gemini-flash-latest',
    ];

const geminiModelCooldown = new Map();
let discoveredGeminiModelsCache = { ts: 0, models: [] };

async function fetchWithTimeout(url, options = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isModelInCooldown(model) {
  const entry = geminiModelCooldown.get(model);
  if (!entry) return false;
  if (Date.now() >= entry.until) {
    geminiModelCooldown.delete(model);
    return false;
  }
  return true;
}

function markModelCooldown(model, status, reason = '') {
  const isPermanent = status === 404;
  const durationMs = isPermanent ? 6 * 60 * 60 * 1000 : status === 400 ? 15 * 1000 : 60 * 1000;
  geminiModelCooldown.set(model, {
    until: Date.now() + durationMs,
    permanent: isPermanent,
  });
  console.warn(
    `⚠️ [GEMINI FAILOVER] ${model} pausado por ${isPermanent ? '6h (404)' : `${Math.round(durationMs / 1000)}s`} | Status: ${status}${reason ? ` | ${reason}` : ''}`
  );
}

async function discoverAvailableGeminiModels(apiKey) {
  if (
    discoveredGeminiModelsCache.models.length > 0 &&
    Date.now() - discoveredGeminiModelsCache.ts < 60 * 60 * 1000
  ) {
    return discoveredGeminiModelsCache.models;
  }

  try {
    const res = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`,
      { method: 'GET' },
      10000
    );
    if (!res.ok) return [];
    const json = await res.json().catch(() => ({}));
    const list = Array.isArray(json.models) ? json.models : [];

    const valid = list
      .filter((m) => {
        const methods = Array.isArray(m.supportedGenerationMethods)
          ? m.supportedGenerationMethods
          : [];
        const name = String(m.name || '').replace(/^models\//, '');
        if (!methods.includes('generateContent')) return false;
        if (!/^gemini-/i.test(name)) return false;
        if (/(embedding|imagen|veo|tts|audio|robotics|computer-use|deep-research|aqa|image-generation|live|gemini-3|gemini-4|argon|carbon|hydrogen|neon)/i.test(name)) {
          return false;
        }
        return true;
      })
      .map((m) => String(m.name).replace(/^models\//, ''))
      .sort((a, b) => {
        const score = (n) => {
          let s = 0;
          if (/flash/i.test(n)) s += 100;
          if (/pro/i.test(n)) s += 50;
          if (/lite/i.test(n)) s -= 5;
          if (/(exp|preview|thinking)/i.test(n)) s -= 15;
          const ver = n.match(/gemini-(\d+(?:\.\d+)?)/i);
          if (ver) s += parseFloat(ver[1]) * 10;
          return s;
        };
        return score(b) - score(a);
      });

    if (valid.length > 0) {
      discoveredGeminiModelsCache = { ts: Date.now(), models: valid };
      console.log(`🔎 [GEMINI AUTO-DESCOBERTA] ${valid.length} modelos disponíveis: ${valid.slice(0, 10).join(', ')}`);
    }
    return valid;
  } catch (err) {
    console.warn('⚠️ [GEMINI AUTO-DESCOBERTA] Falha:', err.message);
    return [];
  }
}

async function buildGeminiModelQueue(apiKey, includeDiscovered = false) {
  const ordered = [...FALLBACK_GEMINI_MODELS];
  if (includeDiscovered) {
    const discovered = await discoverAvailableGeminiModels(apiKey);
    for (const m of discovered) {
      if (!ordered.includes(m)) ordered.push(m);
    }
  }
  const healthy = ordered.filter((m) => !isModelInCooldown(m));
  const softPaused = ordered.filter((m) => {
    const entry = geminiModelCooldown.get(m);
    return entry && !entry.permanent;
  });
  return [...healthy, ...softPaused];
}

async function analyzeMediaWithGemini(base64, mimeType, promptText) {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey || !base64) {
    console.error('❌ [GEMINI MÍDIA] Chave de API ou base64 ausente.');
    return null;
  }

  const cleanBase64 = base64.replace(/^data:[^;]+;base64,/, '').trim();
  const cleanMime = String(mimeType || 'audio/ogg').split(';')[0].trim();
  const tried = new Set();

  for (const pass of [1, 2]) {
    const queue = await buildGeminiModelQueue(apiKey, pass === 2);
    for (const model of queue) {
      if (tried.has(model)) continue;
      tried.add(model);

      try {
        const res = await fetchWithTimeout(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    { text: promptText },
                    { inlineData: { mimeType: cleanMime, data: cleanBase64 } },
                  ],
                },
              ],
            }),
          },
          25000
        );

        if (res.ok) {
          const data = await res.json();
          const resultText = data?.candidates?.[0]?.content?.parts
            ?.map((p) => p.text)
            .filter(Boolean)
            .join('\n')
            .trim();
          if (resultText) {
            if (model !== FALLBACK_GEMINI_MODELS[0]) {
              console.log(`✅ [GEMINI MÍDIA] Respondido via fallback: ${model}`);
            }
            return resultText;
          }
        } else {
          const errText = await res.text().catch(() => '');
          console.error(`❌ [GEMINI MÍDIA ${model}] Status ${res.status}: ${errText.slice(0, 220)}`);
          if (res.status === 401 || res.status === 403) return null;
          markModelCooldown(model, res.status);
        }
      } catch (err) {
        console.error(`❌ [GEMINI MÍDIA ${model}] Exceção:`, err.message);
        markModelCooldown(model, 'TIMEOUT', err.message);
      }
    }
  }
  return null;
}

async function callGeminiWithFallback(apiKey, messagesPayload, tools, preferredModel = null) {
  if (!apiKey) {
    return { ok: false, status: 401, data: { error: 'GEMINI_API_KEY não configurada.' } };
  }

  const tried = new Set();
  let lastError = { ok: false, status: 503, data: { error: 'Todos os modelos Gemini indisponíveis.' } };

  for (const pass of [1, 2]) {
    let queue = await buildGeminiModelQueue(apiKey, pass === 2);
    if (pass === 1 && preferredModel) {
      queue = [preferredModel, ...queue.filter((m) => m !== preferredModel)];
    }

    for (const model of queue) {
      if (tried.has(model)) continue;
      tried.add(model);

      try {
        const res = await fetchWithTimeout(
          'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, temperature: 0.3, messages: messagesPayload, tools }),
          },
          25000
        );
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.choices?.[0]?.message) {
          if (model !== FALLBACK_GEMINI_MODELS[0]) {
            console.log(`✅ [GEMINI CHAT] Respondido via fallback: ${model}`);
          }
          return { ok: true, status: res.status, data, model };
        }

        lastError = { ok: false, status: res.status, data };
        console.error(`❌ [GEMINI CHAT ${model}] Status ${res.status}:`, JSON.stringify(data).slice(0, 240));

        if (res.status === 401 || res.status === 403) {
          return lastError;
        }
        markModelCooldown(model, res.status);
      } catch (err) {
        console.error(`❌ [GEMINI CHAT ${model}] Exceção/Timeout:`, err.message);
        lastError = { ok: false, status: 504, data: { error: err.message } };
        markModelCooldown(model, 'TIMEOUT', err.message);
      }
    }
  }

  const retryModels = FALLBACK_GEMINI_MODELS.filter((m) => {
    const entry = geminiModelCooldown.get(m);
    return !entry?.permanent;
  }).slice(0, 2);

  if (retryModels.length > 0) {
    await new Promise((r) => setTimeout(r, 1500));
    for (const model of retryModels) {
      try {
        const res = await fetchWithTimeout(
          'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, temperature: 0.3, messages: messagesPayload, tools }),
          },
          25000
        );
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.choices?.[0]?.message) {
          console.log(`✅ [GEMINI CHAT EMERGÊNCIA] Respondido via ${model}`);
          return { ok: true, status: res.status, data, model };
        }
        lastError = { ok: false, status: res.status, data };
      } catch (err) {
        lastError = { ok: false, status: 504, data: { error: err.message } };
      }
    }
  }

  return lastError;
}

// Valida se o teste atual realmente retorna #EXTM3U ativo antes de mandar para o Clouddy
async function isNatvTestActiveForClouddy(host, username, password) {
  if (!host || !username || !password) return false;
  try {
    const cleanHost = String(host)
      .replace(/^https?:\/\//i, '')
      .replace(/^xc:\/\//i, '')
      .replace(/\/.*$/, '')
      .trim();
    const url = `http://${cleanHost}/get.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}&type=m3u_plus&output=ts`;
    const res = await fetchWithTimeout(
      url,
      { method: 'GET', headers: { 'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20' } },
      10000
    );
    if (!res.ok) return false;
    const text = await res.text().catch(() => '');
    return /#EXTM3U/i.test(text.slice(0, 300));
  } catch (err) {
    console.warn('⚠️ [CLOUDDY PRÉ-VALIDAÇÃO] Falha ao checar teste atual:', err.message);
    return false;
  }
}

// Helper centralizado para gerar teste REAL (Notifique Opção B -> fallback NATV; exige e-mail válido)
async function createNatvTestForLead(activeReseller, lead, passedEmail = '', forceNew = false) {
  if (!activeReseller?.natv_api_key && !isNotifiqueReseller(activeReseller)) {
    return { ok: false, error: 'Revendedor sem chave NATV/Notifique configurada.' };
  }

  const candidateEmail = String(passedEmail || lead.email || '').trim().toLowerCase();
  if (!isValidEmail(candidateEmail)) {
    return {
      ok: false,
      needs_email: true,
      error: 'E-mail obrigatório não informado. Peça ao cliente um e-mail válido antes de gerar o teste.',
    };
  }

  if (lead.email !== candidateEmail) {
    lead.email = candidateEmail;
    await pool.query('UPDATE leads SET email = $1 WHERE id = $2', [candidateEmail, lead.id]);
  }

  // TRAVA GLOBAL DE 60 MINUTOS: sempre reaproveita o mesmo teste para qualquer app (incluindo Clouddy)
  const existingAgeMin = lead.test_created_at
    ? (Date.now() - new Date(lead.test_created_at).getTime()) / 60000
    : Infinity;

  if (
    lead.natv_username &&
    lead.natv_password &&
    Number.isFinite(existingAgeMin) &&
    existingAgeMin >= 0 &&
    existingAgeMin < 60
  ) {
    console.log(
      `🔒 [TRAVA MESMO TESTE] Teste ${lead.natv_username} ainda válido (${Math.round(existingAgeMin)}/60 min). Reaproveitando para app: ${lead.chosen_app || 'padrão'}.`
    );
    let maxplayerCadastrado = false;
    let maxplayerErro = null;
    const normalizedApp = String(lead.chosen_app || '').toUpperCase().replace(/\s+/g, '');
    if (normalizedApp.includes('MAXPLAYER') && activeReseller.maxplayer_token) {
      const mpSync = await syncUserToMaxPlayer(activeReseller, lead, {
        username: lead.natv_username,
        password: lead.natv_password,
        domain: lead.natv_domain || process.env.XTREAM_HOST || '',
      });
      maxplayerCadastrado = Boolean(mpSync.ok);
      if (!mpSync.ok) maxplayerErro = mpSync.error || 'Falha ao cadastrar no MaxPlayer';
    }
    return {
      ok: true,
      reused: true,
      usuario: lead.natv_username,
      senha: lead.natv_password,
      dominio: lead.natv_domain || process.env.XTREAM_HOST || '',
      maxplayer_cadastrado: maxplayerCadastrado,
      ...(maxplayerErro ? { maxplayer_erro: maxplayerErro } : {}),
    };
  }

  try {
    let natvUser = {};

    // TRAVA NOTIFIQUE: quando usa Notifique, o teste nasce SEMPRE no Notifique (nunca cria teste paralelo na NATV)
    if (isNotifiqueReseller(activeReseller)) {
      const ntTest = await createTestViaNotifique(activeReseller, lead);
      if (!ntTest.ok || !ntTest.username) {
        console.error('❌ [TESTE NOTIFIQUE OBRIGATÓRIO] Falhou:', ntTest.error || 'sem username');
        return {
          ok: false,
          error: ntTest.error || 'Erro ao gerar teste no Gestor Notifique. Tente novamente em instantes.',
        };
      }
      natvUser = {
        username: ntTest.username,
        password: ntTest.password || '',
        domain: ntTest.domain || process.env.XTREAM_HOST || '',
      };
      console.log(`🧪 [TESTE NOTIFIQUE] Criado com sucesso: ${natvUser.username}`);
    } else {
      if (!activeReseller.natv_api_key) {
        return { ok: false, error: 'Revendedor sem chave NATV configurada.' };
      }
      const clientPhone = String(lead.phone || '').replace(/@.*$/, '').replace(/\D/g, '');
      let natvRes = await fetch('https://revenda.pixbot.link/user', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeReseller.natv_api_key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ minutes: '60', ...(clientPhone ? { username: clientPhone } : {}) }),
      });
      natvUser = await natvRes.json().catch(() => ({}));

      if ((!natvRes.ok || !natvUser?.username) && clientPhone) {
        console.warn(`⚠️ [NATV GERAR TESTE] Falhou com username ${clientPhone} (status ${natvRes.status}). Tentando usuário automático...`);
        natvRes = await fetch('https://revenda.pixbot.link/user', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${activeReseller.natv_api_key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ minutes: '60' }),
        });
        natvUser = await natvRes.json().catch(() => ({}));
      }

      if (!natvRes.ok || !natvUser?.username) {
        console.error('❌ [NATV GERAR TESTE] Falha:', natvRes.status, natvUser);
        return { ok: false, error: 'Erro ao gerar teste na NATV.' };
      }
    }

    lead.stage = 'TESTE';
    lead.natv_username = natvUser.username;
    lead.natv_password = natvUser.password || null;
    lead.natv_domain = natvUser.domain || lead.natv_domain || null;
    lead.test_created_at = new Date().toISOString();
    lead.test_ending_alert_sent = false;
    lead.test_ended_alert_sent = false;
    lead.thinking_after_test = false;
    lead.thinking_followup_sent = false;

    await pool.query(
      `UPDATE leads
       SET stage = 'TESTE',
           natv_username = $1,
           natv_password = $2,
           natv_domain = COALESCE($3, natv_domain),
           followup_step = 0,
           test_created_at = now(),
           test_ending_alert_sent = false,
           test_ended_alert_sent = false,
           thinking_after_test = false,
           thinking_followup_sent = false,
           thinking_marked_at = NULL
       WHERE id = $4`,
      [natvUser.username, natvUser.password || null, natvUser.domain || null, lead.id]
    );

    sendMetaCapiEvent(activeReseller, 'StartTrial', {
      lead,
      eventId: `trial_${lead.id}_${natvUser.username}`,
      customData: { content_name: lead.chosen_app || 'Teste Grátis 1h' },
    }).catch(() => {});

    if (shouldDebitBot(activeReseller)) {
      await debitWallet(
        activeReseller.id,
        Number(activeReseller.cost_per_test ?? 0.30),
        'test_created',
        `Teste gerado: ${natvUser.username}`
      );
    }

    let maxplayerCadastrado = false;
    let maxplayerErro = null;
    const normalizedApp = String(lead.chosen_app || '').toUpperCase().replace(/\s+/g, '');
    const isMaxPlayer = normalizedApp.includes('MAXPLAYER');
    if (isMaxPlayer) {
      if (activeReseller.maxplayer_token) {
        console.log(`🔄 [MAXPLAYER] Sincronizando usuário ${natvUser.username} (app: ${lead.chosen_app})...`);
        const mpSync = await syncUserToMaxPlayer(activeReseller, lead, natvUser);
        maxplayerCadastrado = Boolean(mpSync.ok);
        if (!mpSync.ok) {
          maxplayerErro = mpSync.error || 'Falha ao cadastrar no MaxPlayer';
          console.error(`❌ [MAXPLAYER] Falha ao sincronizar ${natvUser.username}: ${maxplayerErro}`);
        }
      } else {
        maxplayerErro = 'Revendedor sem Api-Token do MaxPlayer configurado.';
        console.warn(`⚠️ [MAXPLAYER] Lead escolheu ${lead.chosen_app}, mas revendedor ${activeReseller.id} está sem maxplayer_token salvo.`);
      }
    }

    return {
      ok: true,
      usuario: natvUser.username,
      senha: natvUser.password || '',
      dominio: natvUser.domain || process.env.XTREAM_HOST || '',
      maxplayer_cadastrado: maxplayerCadastrado,
      maxplayer_erro: maxplayerErro,
    };
  } catch (err) {
    console.error('❌ [GERAR TESTE] Exceção:', err.message);
    return { ok: false, error: 'Erro interno ao gerar teste.' };
  }
}

function formatRealTestMessage(activeReseller, lead, testData) {
  const appUpper = String(lead.chosen_app || '').trim().toUpperCase();
  const u = testData.usuario;
  const p = testData.senha;
  const d = testData.dominio;

  if (appUpper.includes('HD PLAYER')) {
    const hdPlayerHost = getResellerHdPlayerHost(activeReseller);
    const macAsk = lead?.hd_player_mac
      ? `Me avisa assim que entrar! 😊`
      : `Se ainda não mandou, pode me mandar uma foto da tela inicial do HD Player mostrando o *MAC* pra gente já deixar seu aparelho vinculado certinho? 📺`;
    return (
      `Seu teste está pronto! No HD Player, escolha a opção *XC ACCOUNT* (ou Conta XC) e preencha estes dados:\n\n` +
      `Host: ${hdPlayerHost}\n` +
      `Usuário: ${u}\n` +
      `Senha: ${p}\n\n` +
      macAsk
    );
  }

  if (appUpper.includes('WATCH HUB') && activeReseller?.watch_hub_code) {
    return (
      `Seu teste está pronto, aqui os dados:\n` +
      `Código: ${activeReseller.watch_hub_code}\n` +
      `Usuário: ${u}\n` +
      `Senha: ${p}`
    );
  }
  if (appUpper.includes('PLAYER MASTER')) {
    return (
      `Seu teste está pronto! Basta abrir o PLAYER MASTER e entrar com estes dados:\n\n` +
      `Código: 4100\n` +
      `Usuário: ${u}\n` +
      `Senha: ${p}`
    );
  }
  if (appUpper === 'PC' || appUpper.includes('COMPUTADOR') || appUpper.includes('NOTEBOOK') || appUpper.includes('VOUASSISTIR') || appUpper.includes('WEB')) {
    return (
      `Seu teste está pronto! Basta acessar pelo navegador no seu computador e entrar com estes dados:\n\n` +
      `Site: vouassistir.com\n` +
      `Código: 4100\n` +
      `Usuário: ${u}\n` +
      `Senha: ${p}`
    );
  }
  if (appUpper.includes('MAXPLAYER') || appUpper.includes('TXS PRO')) {
    return (
      `Seu teste está pronto! Basta abrir o ${lead.chosen_app} e entrar com estes dados:\n\n` +
      `Usuário: ${u}\n` +
      `Senha: ${p}`
    );
  }
  return (
    `Seu teste está pronto! Aqui estão os seus dados de acesso:\n\n` +
    (d ? `URL/Domínio: ${d}\n` : '') +
    `Usuário: ${u}\n` +
    `Senha: ${p}\n\n` +
    `Me avisa assim que conseguir entrar! 😊`
  );
}

const processedMessages = new Set();
const inFlightMessages = new Set();

function markMessageProcessed(msgId) {
  if (!msgId) return;
  processedMessages.add(msgId);
  setTimeout(() => processedMessages.delete(msgId), 2 * 60 * 60 * 1000);
}

async function processIncomingEvolutionMessage(body, dataObj, event, instance) {
  const eventLower = String(event || '').toLowerCase();

  if (eventLower.includes('connection')) {
    const connState = dataObj.state || dataObj.status || dataObj.data?.state;
    if (connState === 'open' && instance) {
      const instCheck = await pool.query(
        `SELECT reseller_id FROM whatsapp_instances WHERE instance_name = $1 LIMIT 1`,
        [instance]
      );
      if (instCheck.rows[0]?.reseller_id) {
        await activateTrialOnFirstConnect(instCheck.rows[0].reseller_id);
      }
    }
    return;
  }

  // Ignora eventos que não são mensagens recebidas (evita envenenar deduplicação)
  if (
    eventLower &&
    (eventLower.includes('contact') ||
      eventLower.includes('chat') ||
      eventLower.includes('presence') ||
      eventLower.includes('group') ||
      eventLower.includes('call') ||
      eventLower.includes('qrcode') ||
      eventLower.includes('logout') ||
      eventLower.includes('send.message') ||
      eventLower.includes('send_message') ||
      eventLower.includes('messages.delete') ||
      eventLower.includes('messages_delete') ||
      eventLower.includes('message.ack'))
  ) {
    return;
  }

  const key = dataObj.key || dataObj.data?.key || {};
  const fromMe = Boolean(key?.fromMe || dataObj.fromMe);

  // Para messages.update, só continua se realmente trouxer conteúdo descriptografado de mensagem (retry E2E)
  if (eventLower.includes('messages.update') || eventLower.includes('messages_update')) {
    const hasUpdatedMsg = Boolean(dataObj?.message || dataObj?.update?.message);
    if (!hasUpdatedMsg || fromMe) return;
  }

  const rawRemoteJid = normalizeWhatsAppJid(key?.remoteJid || dataObj.remoteJid || '');
  const altCandidateRaw =
    key?.remoteJidAlt ||
    key?.participantAlt ||
    key?.senderPn ||
    dataObj.remoteJidAlt ||
    dataObj.senderPn ||
    (!String(key?.remoteJid || '').includes('@g.us') ? key?.participant : '') ||
    '';
  const altRemoteJid = normalizeWhatsAppJid(altCandidateRaw);

  const pushNameEarly = dataObj.pushName || body.pushName || '';
  const isRawLid = rawRemoteJid.endsWith('@lid');
  let resolvedAlt = isPhoneJid(altRemoteJid) ? altRemoteJid : '';

  if (isRawLid && resolvedAlt) {
    rememberLidMapping(rawRemoteJid, resolvedAlt);
  } else if (isRawLid && !resolvedAlt && instance) {
    if (!fromMe) {
      resolvedAlt = await resolveLidToPhoneJid(instance, rawRemoteJid, pushNameEarly);
    } else {
      const cached = lidToPhoneCache.get(rawRemoteJid);
      if (cached?.jid) resolvedAlt = cached.jid;
    }
  }

  const remoteJid = isRawLid && resolvedAlt ? resolvedAlt : rawRemoteJid;
  const cachedLidForPhone = isPhoneJid(remoteJid) ? phoneToLidCache.get(remoteJid)?.jid || '' : '';
  const fallbackJid =
    isRawLid && resolvedAlt
      ? rawRemoteJid
      : resolvedAlt && resolvedAlt !== remoteJid
        ? resolvedAlt
        : cachedLidForPhone && cachedLidForPhone !== remoteJid
          ? cachedLidForPhone
          : '';

  const msgId = key?.id || `${remoteJid}:${Date.now()}`;

  if (!remoteJid || remoteJid.includes('@g.us') || remoteJid === 'status@broadcast') return;
  if (!fromMe) {
    console.log(
      `1. [WEBHOOK] ev=${event || '-'} | inst=${instance} | raw=${rawRemoteJid} | alt=${resolvedAlt || '-'} | fromMe=${fromMe} | msgId=${msgId}`
    );
  }

  // DETECÇÃO DE INTERVENÇÃO HUMANA PELO CELULAR:
  // - No José Suporte: pausa a IA para o humano atender.
  // - No José Vendas: NUNCA pausa a IA; apenas registra a mensagem no histórico (e atualiza usuário manual se enviado).
  if (fromMe) {
    if (!remoteJid.endsWith('@lid') && !isBotEcho(instance, remoteJid, msgId)) {
      const instCheck = await pool.query(
        `SELECT reseller_id, COALESCE(bot_type, 'sales') AS bot_type
         FROM whatsapp_instances WHERE instance_name = $1`,
        [instance]
      );
      const inst = instCheck.rows[0];
      if (inst?.reseller_id) {
        if (inst.bot_type === 'support') {
          await pool.query(
            `UPDATE leads
             SET needs_human = true, last_interaction = now()
             WHERE reseller_id = $1
               AND phone = $2
               AND COALESCE(instance_name, '') LIKE 'jose_sup_%'`,
            [inst.reseller_id, remoteJid]
          );
          console.log(`✋ [HUMANO ASSUMIU NO CELULAR] IA pausada no Suporte para ${remoteJid}`);
        } else {
          const container = unwrapMessageContainer(dataObj);
          const humanText = (
            container.conversation ||
            container.extendedTextMessage?.text ||
            dataObj.text ||
            ''
          ).trim();

          if (humanText) {
            const leadRow = await pool.query(
              `SELECT id FROM leads
               WHERE reseller_id = $1
                 AND phone = $2
                 AND COALESCE(instance_name, '') NOT LIKE 'jose_sup_%'
               ORDER BY last_interaction DESC NULLS LAST
               LIMIT 1`,
              [inst.reseller_id, remoteJid]
            );
            if (leadRow.rows[0]?.id) {
              const leadId = leadRow.rows[0].id;
              await pool.query(
                `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'human', $2)`,
                [leadId, humanText]
              );

              // Se o atendente enviou um Usuário/Senha manual no chat, atualiza no lead para o Pix ativar a conta certa
              const userMatch = humanText.match(/usu[aá]rio\s*:?\s*([a-zA-Z0-9._-]{4,})/i);
              const passMatch = humanText.match(/senha\s*:?\s*([a-zA-Z0-9._-]{4,})/i);
              if (userMatch?.[1]) {
                await pool.query(
                  `UPDATE leads
                   SET natv_username = $1,
                       natv_password = COALESCE($2, natv_password),
                       stage = CASE WHEN COALESCE(UPPER(stage), '') = 'ATIVO' THEN stage ELSE 'TESTE' END
                   WHERE id = $3`,
                  [userMatch[1].trim(), passMatch?.[1]?.trim() || null, leadId]
                );
                console.log(`🔄 [USUÁRIO MANUAL ATUALIZADO] Lead ${leadId} -> ${userMatch[1].trim()}`);
              }
            }
          }
          console.log(`💬 [HUMANO NO VENDAS] Mensagem registrada sem pausar a IA para ${remoteJid}`);
        }
      }
    }
    return;
  }

  // 1. TRAVA CONTRA DUPLICIDADE (NUNCA envenena processedMessages se o evento vier vazio/stub antes da descriptografia E2E!)
  if (processedMessages.has(msgId) || inFlightMessages.has(msgId)) return;
  inFlightMessages.add(msgId);

  try {
    const messageContainer = unwrapMessageContainer(dataObj);
    const adInfo = detectMetaAdContext(messageContainer, dataObj);
    let text = extractIncomingText(messageContainer, dataObj);
    let mediaUrl = null;

    const audioMsg = messageContainer.audioMessage || messageContainer.pttMessage;
    const imageMsg = messageContainer.imageMessage;

    if (!text && !audioMsg && !imageMsg) {
      const keys = Object.keys(messageContainer || {}).filter(
        (k) => !['messageContextInfo', 'senderKeyDistributionMessage'].includes(k)
      );
      const clientAttachmentKeys = [
        'videoMessage',
        'stickerMessage',
        'documentMessage',
        'locationMessage',
        'liveLocationMessage',
        'contactMessage',
        'contactsArrayMessage',
      ];
      const hasClientAttachment = keys.some((k) => clientAttachmentKeys.includes(k));

      if (adInfo.isMetaAd) {
        text = 'Olá, vim pelo anúncio e tenho interesse em saber mais.';
      } else if (hasClientAttachment) {
        text = '[O cliente enviou um vídeo/figurinha/documento/localização.]';
      } else {
        if (keys.length && !keys.every((k) => ['protocolMessage', 'reactionMessage'].includes(k))) {
          console.warn(
            `⚠️ [WEBHOOK IGNORADO SEM TEXTO] De: ${remoteJid} | raw: ${rawRemoteJid} | metaAd=${adInfo.isMetaAd} | msgId=${msgId} | Chaves: ${keys.join(', ')}`
          );
        }
        return;
      }
    }

    // Só marca como processada quando a mensagem tem conteúdo real (texto, áudio, imagem ou CTWA válido)
    markMessageProcessed(msgId);

    console.log(
      `2. [MENSAGEM CAPTURADA] De: ${remoteJid}${adInfo.isMetaAd ? ` [META AD: ${adInfo.source}]` : ''} | Instância: ${instance} | Tipo: ${
        audioMsg ? 'ÁUDIO' : imageMsg ? 'IMAGEM' : 'TEXTO'
      } | Texto: ${text || '[Mídia]'}`
    );

    // PROCESSAMENTO DE ÁUDIO (PTT / Voice Note / Audio)
    if (!text && audioMsg) {
      const base64 = await getEvolutionMediaBase64(instance, dataObj, key);
      if (base64) {
        const mimeType = (audioMsg.mimetype || 'audio/ogg').split(';')[0].trim();
        const transcript = await analyzeMediaWithGemini(
          base64,
          mimeType,
          'Transcreva fielmente em português tudo o que a pessoa falou neste áudio. Retorne apenas a transcrição, sem comentários.'
        );
        if (transcript) {
          text = `(Áudio do cliente): ${transcript}`;
          console.log(`🎙️ [ÁUDIO TRANSCRITO]: ${transcript}`);
        }
      }
      if (!text) text = '[O cliente enviou um áudio que não pôde ser transcrito.]';
    }

    // PROCESSAMENTO DE IMAGEM (FOTOS DE TV, APP, ERRO, COMPROVANTE — SALVA EM DISCO)
    if (imageMsg) {
      const caption = (imageMsg.caption || '').trim();
      const mimeType = (imageMsg.mimetype || 'image/jpeg').split(';')[0].trim();
      const base64 = await getEvolutionMediaBase64(instance, dataObj, key);

      if (base64) {
        try {
          const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';
          const imgName = `chat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
          fs.writeFileSync(path.join(UPLOADS_DIR, imgName), Buffer.from(base64, 'base64'));
          mediaUrl = `${BASE_URL}/uploads/${imgName}`;
        } catch {
          mediaUrl = null;
        }
        const visionPrompt =
          'Analise esta imagem enviada por um cliente de streaming/IPTV no WhatsApp. ' +
          'Descreva objetivamente em português: ' +
          '1) Qual aplicativo está aberto na tela — TRANSCREVA O NOME EXATO palavra por palavra na ordem em que aparece, sem corrigir nem adivinhar (ATENÇÃO: nomes parecidos são apps diferentes, ex: "MASTER PLAYER"/"MASTER" ≠ "PLAYER MASTER", "IBO Player"/"IPTV Smarters"/"Bob Player"/"Duplecast" ≠ "HD PLAYER"/"WATCH HUB"/"MAXPLAYER"/"LOBO PLAYER"/"TOPTV"; se o nome do app não estiver legível, diga isso claramente); ' +
          '2) Se for tela de login, TRANSCREVA EXATAMENTE caractere por caractere o que está digitado nos campos de Código/Servidor, Usuário e Senha; ' +
          '3) Qualquer mensagem de erro exibida (ex: "Servidor rejeitou as credenciais", "Invalid credentials"); ' +
          '4) Se for teste de velocidade (ex: fast.com / Speedtest), informe EXATAMENTE o número da velocidade em Mbps ou Kbps; ' +
          '5) Se aparece tela de pagamento/licença, código/MAC/Device Key, ou comprovante PIX (com valor e status). Seja direto e preciso.';
        const visionAnalysis = await analyzeMediaWithGemini(base64, mimeType, visionPrompt);

        if (visionAnalysis) {
          console.log(`👁️ [IMAGEM ANALISADA]: ${visionAnalysis.slice(0, 150)}...`);
          text = caption
            ? `${caption}\n[Análise da foto enviada pelo cliente]: ${visionAnalysis}`
            : `[Análise da foto enviada pelo cliente]: ${visionAnalysis}`;
        } else {
          text = caption || '[O cliente enviou uma foto.]';
        }
      } else {
        if (imageMsg.jpegThumbnail) {
          const thumb = typeof imageMsg.jpegThumbnail === 'string'
            ? imageMsg.jpegThumbnail
            : Buffer.from(imageMsg.jpegThumbnail).toString('base64');
          mediaUrl = `data:image/jpeg;base64,${thumb}`;
        }
        text = caption || '[O cliente enviou uma foto.]';
      }
    }

    if (!text && !mediaUrl) {
      return;
    }

    const pushName =
      dataObj.pushName ||
      body.pushName ||
      (isRawLid ? lidResolvedNameCache.get(rawRemoteJid) : '') ||
      'Cliente';

    // 2. Busca o revendedor
    const instRes = await pool.query(
      `SELECT r.*, COALESCE(wi.bot_type, 'sales') AS bot_type
       FROM whatsapp_instances wi
       JOIN resellers r ON r.id = wi.reseller_id
       WHERE wi.instance_name = $1`,
      [instance]
    );
    const activeReseller = instRes.rows[0];
    if (!activeReseller) {
      console.warn(`⚠️ [INSTÂNCIA NÃO ENCONTRADA] Instância "${instance}" não cadastrada em whatsapp_instances.`);
      return;
    }

    const isSupportBot = activeReseller?.bot_type === 'support';
    const botBlocked = activeReseller.bot_active === false || !canUseBot(activeReseller);

    // 3. Busca ou cria Lead (separando Vendas de Suporte e unificando @lid com @s.whatsapp.net)
    const candidatePhones = [...new Set([remoteJid, rawRemoteJid, fallbackJid].filter(Boolean))];
    const cleanPhone10 = isPhoneJid(remoteJid)
      ? remoteJid.replace(/@.*$/, '').replace(/\D/g, '').slice(-10)
      : '';

    let leadRes = await pool.query(
      `SELECT * FROM leads
       WHERE reseller_id = $1
         AND (COALESCE(instance_name, '') LIKE 'jose_sup_%') = $5
         AND (
           phone = ANY($2::text[])
           OR ($3 <> '' AND phone NOT LIKE '%@lid' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3)
         )
       ORDER BY CASE WHEN phone = $4 THEN 0 WHEN phone NOT LIKE '%@lid' THEN 1 ELSE 2 END, last_interaction DESC NULLS LAST
       LIMIT 1`,
      [activeReseller.id, candidatePhones, cleanPhone10, remoteJid, isSupportBot]
    );
    let lead = leadRes.rows[0];

    const previewMsg = imageMsg ? (imageMsg.caption || '📷 Foto enviada') : text;
    const detectedEmail = extractEmailFromText(text);

    if (!lead) {
      const insertLead = await pool.query(
        `INSERT INTO leads (reseller_id, phone, name, email, last_message, instance_name, last_client_message_at)
         VALUES ($1, $2, $3, $4, $5, $6, now()) RETURNING *`,
        [activeReseller.id, remoteJid, pushName, detectedEmail || null, previewMsg, instance]
      );
      lead = insertLead.rows[0];

      if (!isSupportBot) {
        sendMetaCapiEvent(activeReseller, 'Lead', {
          lead,
          eventId: `lead_${lead.id}`,
        }).catch(() => {});
      }
    } else {
      // Se o lead existia apenas como @lid e agora temos o telefone real, atualiza para o telefone real
      const nextPhone =
        lead.phone && String(lead.phone).endsWith('@lid') && isPhoneJid(remoteJid)
          ? remoteJid
          : lead.phone;
      const nextEmail = detectedEmail || lead.email || null;
      const alreadyTested =
        String(lead.stage || '').toUpperCase() === 'TESTE' || Boolean(lead.natv_username);
      const saidWillThinkNow = !isSupportBot && alreadyTested && isThinkingOrDeferringMessage(text);

      if (saidWillThinkNow) {
        await pool.query(
          `UPDATE leads
           SET last_message = $1,
               last_interaction = now(),
               last_client_message_at = now(),
               archived = false,
               instance_name = $2,
               email = COALESCE($3, email),
               phone = $5,
               thinking_after_test = true,
               thinking_followup_sent = false,
               thinking_marked_at = COALESCE(thinking_marked_at, now())
           WHERE id = $4`,
          [previewMsg, instance, nextEmail, lead.id, nextPhone]
        );
        lead.thinking_after_test = true;
        lead.thinking_followup_sent = false;
        console.log(`🤔 [VAI PENSAR DETECTADO] Remarketing normal suspenso para ${remoteJid} (1 lembrete amigável dentro de 12h).`);
      } else {
        await pool.query(
          `UPDATE leads
           SET last_message = $1,
               last_interaction = now(),
               last_client_message_at = now(),
               archived = false,
               followup_step = CASE WHEN COALESCE(thinking_after_test, false) = true THEN followup_step ELSE 0 END,
               instance_name = $2,
               email = COALESCE($3, email),
               phone = $5
           WHERE id = $4`,
          [previewMsg, instance, nextEmail, lead.id, nextPhone]
        );
      }

      lead.phone = nextPhone;
      lead.instance_name = instance;
      if (detectedEmail && lead.email !== detectedEmail) {
        lead.email = detectedEmail;
        console.log(`📧 [E-MAIL CAPTURADO] Lead ${lead.id}: ${detectedEmail}`);
      }
    }

    // Em recuperação a mensagem do cliente já está no banco (evita duplicar no histórico)
    if (!body.__recovery) {
      await pool.query(
        `INSERT INTO messages (lead_id, sender, content, media_url) VALUES ($1, 'client', $2, $3)`,
        [lead.id, text, mediaUrl]
      );
    }

    if (botBlocked) {
      console.warn(
        `⛔ [BOT BLOQUEADO] Instância ${instance} | bot_active=${activeReseller.bot_active} | saldo=${activeReseller.wallet_balance} (lead salvo, sem resposta)`
      );
      return;
    }
    
        // Respeita a pausa da IA (botão Pausar IA) tanto no Vendas quanto no Suporte
    if (lead.needs_human) {
      console.log(`⏸️ [IA PAUSADA] Ignorando resposta automática para ${remoteJid}`);
      return;
    }

    // 4. Histórico recente (filtrando marcações técnicas para a IA não imitar colchetes)
    const histRes = await pool.query(
      `SELECT sender, content FROM messages WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 12`,
      [lead.id]
    );
    const history = histRes.rows
      .reverse()
      .filter((m) => !/^\[(Logo enviado|V[ií]deo tutorial enviado|V[ií]deo DNS enviado|[ÁA]udio de remarketing enviado)/i.test(String(m.content || '').trim()))
      .map((m) => ({
        role: m.sender === 'client' ? 'user' : 'assistant',
        content: m.sender === 'human' ? `[Atendente humano enviou]: ${m.content}` : m.content,
      }));

    const tools = [
      {
        type: 'function',
        function: {
          name: 'enviar_logo_app',
          description: 'Envia a imagem do logo e o vídeo tutorial específico da TV para o aplicativo recomendado.',
          parameters: {
            type: 'object',
            properties: {
              app_name: { type: 'string', description: 'Nome exato do aplicativo recomendado.' },
              tv_brand: {
                type: 'string',
                description: 'Marca ou sistema da TV/aparelho do cliente (ex: samsung, lg, roku, android, ios, philips, aoc, tcl, panasonic, sony).',
              },
            },
            required: ['app_name'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'enviar_video_dns',
          description: 'Envia o vídeo tutorial de como alterar/corrigir o DNS na TV do cliente para resolver travamentos ou bloqueio de operadora.',
          parameters: {
            type: 'object',
            properties: {
              tv_brand: {
                type: 'string',
                description: 'Marca ou sistema da TV/aparelho do cliente (ex: samsung, lg, roku, android, philips, aoc, tcl, panasonic, sony, geral).',
              },
            },
            required: ['tv_brand'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'gerar_teste',
          description: 'Gera um teste grátis de 60 minutos na conta NATV/Notifique do revendedor (exige e-mail válido do cliente antes de gerar).',
          parameters: {
            type: 'object',
            properties: {
              email: {
                type: 'string',
                description: 'E-mail válido informado pelo cliente (obrigatório para liberar o teste).',
              },
              app_name: {
                type: 'string',
                description: 'Nome do aplicativo ou aparelho que o cliente está usando (ex: MAXPLAYER, HD PLAYER, WATCH HUB, PLAYER MASTER, LOBO PLAYER, PC).',
              },
            },
            required: ['email'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'consultar_status_natv',
          description: 'Consulta na NATV se o usuário do cliente está ativo, vencido, bloqueado e telas.',
          parameters: {
            type: 'object',
            properties: { username: { type: 'string', description: 'Nome de usuário do cliente na NATV.' } },
            required: ['username'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'gerar_pix_plano',
          description: 'Gera o link da página de pagamento Pix na conta Mercado Pago do revendedor. Sempre passe months e screens corretamente (1, 2, 3 ou 4 telas).',
          parameters: {
            type: 'object',
            properties: {
              months: { type: 'number', enum: [1, 3, 6, 12] },
              screens: { type: 'number', enum: [1, 2, 3, 4], description: 'Quantidade de telas escolhida pelo cliente (1, 2, 3 ou 4).' },
            },
            required: ['months', 'screens'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'marcar_vai_pensar',
          description: 'Marca que o cliente (após fazer o teste) respondeu que vai pensar ou responder depois, suspendendo o remarketing normal e agendando apenas 1 contato amigável após 24 horas.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'configurar_clouddy',
          description: 'Cria automaticamente o teste (Notifique/NATV) se necessário, cria o e-mail/conta no Clouddy, valida o cadastro e injeta a lista M3U/Xtream do cliente.',
          parameters: {
            type: 'object',
            properties: {
              client_email: {
                type: 'string',
                description: 'E-mail de contato do cliente (opcional, o sistema gera o e-mail Clouddy automaticamente).',
              },
            },
            required: [],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'registrar_mac_hdplayer',
          description: 'Registra o endereço MAC do aplicativo HD Player enviado pelo cliente e alerta o revendedor no WhatsApp de suporte com o link de ativação NATV (sem pausar a IA).',
          parameters: {
            type: 'object',
            properties: {
              mac_address: {
                type: 'string',
                description: 'Endereço MAC exibido na tela do HD Player (ex: aa:bb:cc:dd:ee:ff).',
              },
            },
            required: ['mac_address'],
          },
        },
      },
      {
        type: 'function',
        function: {
                    name: 'chamar_humano',
          description: 'Uso EXCLUSIVO para erros definitivos que o bot não consegue resolver sozinho (falha real em ferramenta, problema de pagamento ou cliente insistindo em humano). NUNCA chamar apenas porque o Clouddy ou o teste está sendo criado/processado.',
          parameters: { type: 'object', properties: {} },
        },
      },
    ];

    const leadContextNote =
      `[DADOS ATUAIS DO LEAD PARA CONFERÊNCIA]\n` +
      `- Estágio: ${lead.stage || 'NOVO'}\n` +
      `- E-mail do lead: ${isValidEmail(lead.email) ? lead.email : 'Não informado (OBRIGATÓRIO pedir antes de gerar teste)'}\n` +
      `- App escolhido: ${lead.chosen_app || 'Ainda não escolhido'}\n` +
      `- Usuário NATV gerado: ${lead.natv_username || 'Nenhum'}\n` +
      `- Senha NATV gerada: ${lead.natv_password || 'Nenhuma'}\n` +
      `- Domínio NATV gerado: ${lead.natv_domain || process.env.XTREAM_HOST || 'Não informado'}\n` +
      `- MAC HD Player salvo: ${lead.hd_player_mac || 'Ainda não informado'}\n` +
      `- Código Watch Hub da revenda: ${activeReseller.watch_hub_code || 'Não configurado'}`;

    const messagesPayload = [
      {
        role: 'system',
        content: `${isSupportBot ? buildSupportPrompt(activeReseller) : buildSalesPrompt(activeReseller)}\n\n${leadContextNote}`,
      },
      ...history,
    ];

    const apiKey = (process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY || '').trim();

    // 5. Primeira chamada ao Gemini (com retentativa automática + fallback para nunca deixar lead sem resposta)
    let aiRes = await callGeminiWithFallback(apiKey, messagesPayload, tools);
    if (!aiRes.ok) {
      console.warn(`⚠️ [GEMINI RETRY] 1ª tentativa falhou (${aiRes.status}). Tentando novamente em 2.5s...`);
      await new Promise((r) => setTimeout(r, 2500));
      aiRes = await callGeminiWithFallback(apiKey, messagesPayload, tools);
    }
    let aiData = aiRes.data;
    if (!aiRes.ok) {
      console.error('❌ [ERRO API GEMINI APÓS RETRY]:', aiRes.status, JSON.stringify(aiData));
      const emergencyReply = isSupportBot
        ? 'Oi! Recebi sua mensagem 😊 Só um instante que já estou verificando o seu atendimento por aqui. Pode me informar seu usuário para agilizar?'
        : !lead.natv_username
          ? 'Olá! Seja muito bem-vindo! 😊 Posso liberar um teste grátis de 1 hora pra você conhecer nossos canais, filmes e séries. Qual é a marca da sua TV ou aparelho?'
          : 'Oi! Recebi sua mensagem 😊 Só um segundinho que estou verificando aqui pra você, já te respondo!';
      const emergSent = await sendWhatsAppWithFallback(instance, remoteJid, fallbackJid, emergencyReply, key);
      if (emergSent.ok) {
        await pool.query(`INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`, [lead.id, emergencyReply]).catch(() => {});
        await pool.query('UPDATE leads SET last_message = $1, last_interaction = now() WHERE id = $2', [emergencyReply, lead.id]).catch(() => {});
      }
      return;
    }

    let msg = aiData.choices?.[0]?.message;
    let sentLogoApp = null;

    // 6. Execução de ferramentas (suporta múltiplas rodadas encadeadas)
    let toolRound = 0;
    while (msg?.tool_calls?.length && toolRound < 3) {
      toolRound++;
      messagesPayload.push(msg);

      for (const toolCall of msg.tool_calls) {
        const fnName = toolCall.function.name;
        const args = JSON.parse(toolCall.function.arguments || '{}');
        let toolResult = 'ok';

                if (fnName === 'enviar_logo_app') {
          const appName = String(args.app_name || '').trim();
          const tvBrand = String(args.tv_brand || '').trim();
          const tvSlug = normalizeTvSlug(tvBrand);
          const allResellerApps = getResellerApps(activeReseller, true);
          const brandApps = tvSlug && Array.isArray(allResellerApps[tvSlug]) ? allResellerApps[tvSlug] : [];
          const flatApps = Object.values(allResellerApps).flat();
          const customMatch =
            brandApps.find((a) => a.name.toUpperCase() === appName.toUpperCase()) ||
            flatApps.find((a) => a.name.toUpperCase() === appName.toUpperCase());
          const logoUrl = customMatch?.logo || APP_LOGOS[appName.toUpperCase()] || '';

          lead.chosen_app = appName;
          sentLogoApp = appName;
          await pool.query('UPDATE leads SET chosen_app = $1 WHERE id = $2', [appName, lead.id]);

          // Se o lead já tem teste gerado (ex: veio do HD Player) e trocou para MAXPLAYER, cadastra na API do MaxPlayer agora
          let maxplayerNote = '';
          if (
            appName.toUpperCase().replace(/\s+/g, '').includes('MAXPLAYER') &&
            lead.natv_username &&
            lead.natv_password
          ) {
            if (activeReseller.maxplayer_token) {
              console.log(`🔄 [MAXPLAYER TROCA DE APP] Cadastrando teste existente ${lead.natv_username} no MaxPlayer...`);
              const mpSync = await syncUserToMaxPlayer(activeReseller, lead, {
                username: lead.natv_username,
                password: lead.natv_password,
                domain: lead.natv_domain || process.env.XTREAM_HOST || '',
              });
              if (mpSync.ok) {
                maxplayerNote = ` IMPORTANTE: O teste existente (${lead.natv_username}) JÁ FOI CADASTRADO na API do MaxPlayer com sucesso.`;
              } else {
                maxplayerNote = ` ATENÇÃO: Falha ao cadastrar na API do MaxPlayer (${mpSync.error || 'erro'}). NÃO envie usuário/senha para o MaxPlayer — indique imediatamente o próximo app da lista.`;
              }
            } else {
              maxplayerNote = ` ATENÇÃO: Revenda sem token do MaxPlayer configurado. NÃO indique o MaxPlayer nem envie credenciais para ele.`;
            }
          }

          if (logoUrl) {
            await sendWhatsAppImage(instance, remoteJid, logoUrl, `Procura por esse ícone na loja: ${appName} 📺`, fallbackJid);
            await pool.query(
              `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
              [lead.id, `[Logo enviado: ${appName}]`]
            );
          }

          const videoFile = resolveAppVideoFile(tvBrand, appName, customMatch);
          const videoSent = await sendWhatsAppVideo(
            instance,
            remoteJid,
            videoFile,
            `👆 Veja esse vídeo curtinho de como instalar e configurar o ${appName}${tvBrand ? ` na TV ${tvBrand.toUpperCase()}` : ''}!`,
            fallbackJid
          );
          if (videoSent) {
            await pool.query(
              `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
              [lead.id, `[Vídeo tutorial enviado: ${videoFile}]`]
            );
          }

          if (logoUrl || videoSent) {
            toolResult = `${logoUrl ? `Logo do ${appName}` : ''}${logoUrl && videoSent ? ' e ' : ''}${videoSent ? `vídeo tutorial (${videoFile})` : ''} enviado com sucesso.${maxplayerNote} Agora responda ao cliente em texto curto pedindo para instalar o ${appName} na loja da TV e mandar foto da tela inicial quando abrir.`;
          } else {
            toolResult = `App ${appName} registrado (sem imagem de logo ou vídeo ainda cadastrado).${maxplayerNote} Agora responda ao cliente em texto curto orientando a instalar o ${appName} e avisar quando abrir.`;
          }
        }

        if (fnName === 'enviar_video_dns') {
          const tvBrand = String(args.tv_brand || 'geral').trim();
          const dnsVideo = resolveDnsVideoFile(tvBrand);
          const videoSent = await sendWhatsAppVideo(
            instance,
            remoteJid,
            dnsVideo,
            `🔧 Veja esse vídeo rapidinho ensinando como ajustar o DNS na sua TV${tvBrand && tvBrand !== 'geral' ? ` (${tvBrand.toUpperCase()})` : ''} para destravar o sinal!`,
            fallbackJid
          );
          if (videoSent) {
            await pool.query(
              `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
              [lead.id, `[Vídeo DNS enviado: ${dnsVideo}]`]
            );
            toolResult = `Vídeo tutorial de ajuste de DNS (${dnsVideo}) enviado com sucesso para o cliente. Agora responda em texto curto pedindo para ele seguir o passo a passo do vídeo, reiniciar o app e avisar se normalizou.`;
          } else {
            toolResult = `Ainda não há vídeo de DNS cadastrado para "${tvBrand}" na pasta /videos. Passe uma orientação curta por texto (alterar DNS da rede da TV para 1.1.1.1 ou 8.8.8.8) ou chame chamar_humano se o cliente tiver dificuldade.`;
          }
        }

        if (fnName === 'marcar_vai_pensar') {
          await pool.query(
            `UPDATE leads
             SET thinking_after_test = true,
                 thinking_followup_sent = false,
                 thinking_marked_at = COALESCE(thinking_marked_at, now())
             WHERE id = $1`,
            [lead.id]
          );
          lead.thinking_after_test = true;
          lead.thinking_followup_sent = false;
          console.log(`🤔 [TOOL marcar_vai_pensar] Ativado para lead ${lead.id} (${remoteJid}).`);
          toolResult = 'Registrado com sucesso. O remarketing normal foi suspenso e apenas 1 mensagem amigável será enviada em 24h. Responda de forma educada e sem pressão.';
        }

        if (fnName === 'consultar_status_natv') {
          const busca = String(args.username || lead.natv_username || lead.phone || '').trim().toLowerCase();
          if (!activeReseller.natv_api_key) {
            toolResult = 'Erro: revendedor sem chave NATV configurada.';
          } else {
            try {
              const baseUrl = (process.env.NATV_API_URL || 'https://revenda.pixbot.link').replace(/\/$/, '');
              const natvRes = await fetch(`${baseUrl}/report/allusers`, {
                method: 'GET',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${activeReseller.natv_api_key}` },
              });
              if (natvRes.ok) {
                const data = await natvRes.json();
                const lista = Array.isArray(data) ? data : data.users || data.data || data.clients || [];
                const buscaLimpa = busca.replace(/\D/g, '');
                const found = lista.find((u) => {
                  const userLogin = String(u.u || '').trim().toLowerCase();
                  const userLimpo = userLogin.replace(/\D/g, '');
                  return userLogin === busca || (buscaLimpa.length >= 8 && userLimpo.endsWith(buscaLimpa.slice(-8)));
                });
                if (!found) {
                  toolResult = JSON.stringify({ encontrado: false, mensagem: 'Usuário não encontrado no painel NATV.' });
                } else {
                  lead.natv_username = found.u;
                  await pool.query('UPDATE leads SET natv_username = $1, natv_password = COALESCE($2, natv_password) WHERE id = $3', [
                    found.u,
                    found.p || null,
                    lead.id,
                  ]);
                  const expMs = found.e ? Date.parse(String(found.e).replace(' ', 'T')) : NaN;
                  const expired = !Number.isNaN(expMs) && expMs < Date.now();
                  const ultimoAcesso = found.l || null;
                  const maxTelas = Number(found.c || 1);
                  let usoRecente = false;
                  if (ultimoAcesso) {
                    const dataAcesso = new Date(ultimoAcesso.replace(' ', 'T') + '-03:00');
                    const diffMinutos = (Date.now() - dataAcesso.getTime()) / 60000;
                    if (!Number.isNaN(diffMinutos) && diffMinutos >= -5 && diffMinutos <= 15) usoRecente = true;
                  }
                  toolResult = JSON.stringify({
                    encontrado: true,
                    usuario: found.u,
                    senha: found.p || null,
                    dominio: lead.natv_domain || process.env.XTREAM_HOST || null,
                    mac_hd_player: lead.hd_player_mac || null,
                    status: expired ? 'VENCIDO' : String(found.t || 'ATIVO').toUpperCase(),
                    bloqueado: found.b === 'Yes' || found.b === true,
                    vencimento: found.e || 'Não informado',
                    max_telas: maxTelas,
                    ultimo_acesso: ultimoAcesso,
                    possivel_tela_ocupada: maxTelas === 1 && usoRecente,
                  });
                }
              } else {
                toolResult = JSON.stringify({ encontrado: false, erro: 'Painel NATV temporariamente ocupado.' });
              }
            } catch {
              toolResult = JSON.stringify({ encontrado: false, erro: 'Erro interno ao consultar NATV.' });
            }
          }
        }

        if (fnName === 'gerar_teste') {
          const passedApp = String(args.app_name || '').trim();
          const passedEmail = String(args.email || '').trim().toLowerCase();
          if (passedApp && passedApp.toUpperCase() !== String(lead.chosen_app || '').toUpperCase()) {
            lead.chosen_app = passedApp;
            await pool.query('UPDATE leads SET chosen_app = $1 WHERE id = $2', [passedApp, lead.id]);
          }
          const created = await createNatvTestForLead(activeReseller, lead, passedEmail);
          if (created.ok) {
            const isMaxApp = String(lead.chosen_app || '').toUpperCase().replace(/\s+/g, '').includes('MAXPLAYER');
            if (isMaxApp && !created.maxplayer_cadastrado) {
              toolResult = JSON.stringify({
                ok: false,
                app_escolhido: lead.chosen_app,
                maxplayer_cadastrado: false,
                erro: created.maxplayer_erro || 'Falha ao cadastrar o usuário na API do MaxPlayer.',
                instrucao:
                  'NÃO diga que cadastrou no MaxPlayer e NÃO envie usuário/senha para o MaxPlayer (vai dar senha inválida). Indique imediatamente o próximo aplicativo da lista dessa TV (ex: Watch Hub ou HD Player) chamando enviar_logo_app, ou chame chamar_humano se não houver outra opção.',
              });
            } else {
              toolResult = JSON.stringify({
                email_cliente: lead.email,
                app_escolhido: lead.chosen_app || '',
                codigo_watch_hub: activeReseller.watch_hub_code || '',
                maxplayer_cadastrado: created.maxplayer_cadastrado,
                usuario: created.usuario,
                senha: created.senha,
                dominio: created.dominio,
              });
            }
          } else {
            toolResult = created.error || 'Erro ao gerar teste na NATV.';
          }
        }

        if (fnName === 'gerar_pix_plano') {
          const screens = Number(args.screens) || 1;
          const months = Number(args.months) || 1;
          const amount = getEffectivePlanPrice(activeReseller, screens, months);
          if (!amount) {
            toolResult = `Plano indisponível para ${screens} tela(s) e ${months} mês(es).`;
          } else if (!activeReseller.mp_access_token) {
            toolResult = 'Erro: revendedor sem Mercado Pago configurado. Chame um humano.';
          } else if (!lead.natv_username) {
            toolResult = 'Erro: cliente ainda não possui usuário identificado.';
          } else {
            const payerEmail = isValidEmail(lead.email)
              ? lead.email
              : `${lead.natv_username}@cliente.com`;
            const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${activeReseller.mp_access_token}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `plan-${lead.id}-${Date.now()}`,
              },
              body: JSON.stringify({
                transaction_amount: amount,
                description: `Plano ${months} mês(es) - ${screens} tela(s) - ${lead.natv_username}`,
                payment_method_id: 'pix',
                payer: { email: payerEmail },
                external_reference: `${lead.id}|${months}|${screens}`,
                notification_url: `${BASE_URL}/api/webhooks/mp-reseller/${activeReseller.id}`,
              }),
            });
            const payment = await mpRes.json();
            const txData = payment.point_of_interaction?.transaction_data;
            const pixCode = txData?.qr_code;
            if (pixCode) {
              const pixPageUrl = savePixPage({
                paymentId: payment.id,
                resellerId: activeReseller.id,
                qrCode: pixCode,
                qrCodeBase64: txData?.qr_code_base64 || '',
                amount,
                description: `Plano ${months} ${months === 1 ? 'mês' : 'meses'} (${screens} ${screens === 1 ? 'tela' : 'telas'})`,
              });

              toolResult = JSON.stringify({
                valor: amount,
                meses: months,
                telas: screens,
                link_pagina_pix: pixPageUrl,
                instrucao: 'Envie apenas o link_pagina_pix para o cliente copiar o Pix com 1 clique ou ler o QR Code.',
              });
            } else {
              toolResult = 'Erro ao gerar Pix no Mercado Pago.';
            }
          }
        }

        if (fnName === 'configurar_clouddy') {
          const contactEmail = String(args.client_email || lead.email || '').trim();

          if (String(lead.chosen_app || '').toUpperCase() !== 'CLOUDDY') {
            lead.chosen_app = 'CLOUDDY';
            await pool.query('UPDATE leads SET chosen_app = $1 WHERE id = $2', ['CLOUDDY', lead.id]);
          }

          // Usa o mesmo teste já gerado enquanto não passar de 60 minutos
          const ageMin = lead.test_created_at
            ? (Date.now() - new Date(lead.test_created_at).getTime()) / 60000
            : Infinity;
          const testStillValid =
            Boolean(lead.natv_username && lead.natv_password) &&
            Number.isFinite(ageMin) &&
            ageMin >= 0 &&
            ageMin < 60;

          if (!testStillValid) {
            if (!isValidEmail(contactEmail)) {
              toolResult = 'Erro: peça primeiro um e-mail válido ao cliente para liberar o teste antes de configurar o Clouddy.';
            } else {
              console.log(`🔄 [CLOUDDY] Gerando teste para ${lead.phone}...`);
              const autoTest = await createNatvTestForLead(activeReseller, lead, contactEmail);
              if (!autoTest.ok) {
                toolResult = autoTest.error || 'Erro ao gerar teste antes de configurar o Clouddy.';
              } else {
                lead.natv_username = autoTest.usuario;
                lead.natv_password = autoTest.senha;
                lead.natv_domain = autoTest.dominio || lead.natv_domain;
              }
            }
          } else {
            console.log(`🔒 [CLOUDDY] Usando o MESMO teste já gerado (${lead.natv_username},${Math.round(ageMin)}/60 min).`);
          }

          if (lead.natv_username && lead.natv_password && toolResult === 'ok') {
            const waitClouddyMsg =
              'Perfeito! O acesso do *Clouddy* demora uns minutinhos para ficar pronto, já estou criando e configurando a sua lista agora. Assim que finalizar eu te mando os dados por aqui! 📺⏳';
            await sendWhatsAppWithFallback(instance, remoteJid, fallbackJid, waitClouddyMsg, key);
            await pool.query(
              `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
              [lead.id, waitClouddyMsg]
            ).catch(() => {});

            const host = lead.natv_domain || getResellerHdPlayerHost(activeReseller);
            const clouddyRes = await addPlaylistToClouddy({
              email: contactEmail,
              playlistName: activeReseller.bot_name || 'TV Online',
              m3uUrl: host,
              xtreamUser: lead.natv_username,
              xtreamPass: lead.natv_password,
            });

            if (clouddyRes.ok) {
              toolResult = JSON.stringify({
                ok: true,
                clouddy_email: clouddyRes.clouddyEmail || clouddyRes.email,
                clouddy_password: clouddyRes.clouddyPassword || clouddyRes.password,
                instrucao: 'Envie exatamente este clouddy_email e clouddy_password para o cliente digitar no app Clouddy da TV e entrar, SEM colocar asteriscos em volta do e-mail ou senha. NÃO chame chamar_humano.',
              });
            } else {
              toolResult = JSON.stringify({
                ok: false,
                erro: clouddyRes.error || 'Falha na automação do Clouddy.',
                instrucao: 'A criação automática do Clouddy falhou de vez. Somente agora chame chamar_humano para o suporte finalizar manualmente.',
              });
            }
          } else if (toolResult === 'ok') {
            toolResult = 'Erro: o teste foi criado mas não retornou usuário e senha completos para enviar ao Clouddy. Chame chamar_humano.';
          }
        }

        if (fnName === 'registrar_mac_hdplayer') {
          const mac = String(args.mac_address || '').trim().toUpperCase();
          if (!mac) {
            toolResult = 'Erro: MAC não informado. Oriente o cliente a usar a opção XC ACCOUNT no HD Player.';
          } else {
            lead.hd_player_mac = mac;
            await pool.query(
              `UPDATE leads SET hd_player_mac = $1, chosen_app = COALESCE(NULLIF(chosen_app, ''), 'HD PLAYER') WHERE id = $2`,
              [mac, lead.id]
            );

            let autoTest = null;
            if (!lead.natv_username && !isSupportBot && (activeReseller.natv_api_key || isNotifiqueReseller(activeReseller)) && isValidEmail(lead.email)) {
              autoTest = await createNatvTestForLead(activeReseller, lead, lead.email);
            }

            if (activeReseller.support_whatsapp) {
              const digits = String(activeReseller.support_whatsapp).replace(/\D/g, '');
              const supportNumber = digits.length <= 11 ? `55${digits}` : digits;
              const clientPhone = String(lead.phone || '').replace(/@.*$/, '');
              const macAlert =
                `📺 *MAC HD Player Capturado!*\n\n` +
                `Cliente: ${lead.name || 'Sem nome'}\n` +
                `WhatsApp: ${clientPhone}\n` +
                `E-mail: ${lead.email || 'Não informado'}\n` +
                `Usuário NATV: ${lead.natv_username || 'Ainda não gerado'}\n` +
                `MAC: ${mac}\n\n` +
                `📲 *Vincular no @painel_natvbot:* Usuário → *Apps* → *HDPlayer* → enviar o MAC acima.`;

              const sent = await sendWhatsAppText(instance, supportNumber, macAlert);
              console.log(`📺 [MAC HD PLAYER] Salvo (${mac}) e disparado para ${supportNumber} | OK: ${sent.ok}`);
            }

            const hdPlayerHost = getResellerHdPlayerHost(activeReseller);
            if (autoTest?.ok) {
              toolResult = JSON.stringify({
                mac_salvo: mac,
                teste_gerado_automaticamente: true,
                app_escolhido: 'HD PLAYER',
                host_xc_account: hdPlayerHost,
                usuario: autoTest.usuario,
                senha: autoTest.senha,
                aviso: `Entregue o acesso 100% pelo método XC ACCOUNT usando EXATAMENTE Host: ${hdPlayerHost}, junto com este usuario e senha reais. NUNCA envie links de revendedor ao cliente.`,
              });
            } else if (!isValidEmail(lead.email) && !lead.natv_username) {
              toolResult = JSON.stringify({
                mac_salvo: mac,
                needs_email: true,
                aviso: 'MAC salvo! Peça o e-mail do cliente para gerar o teste grátis e liberar o acesso via XC ACCOUNT.',
              });
            } else {
              toolResult = JSON.stringify({
                mac_salvo: mac,
                host_xc_account: hdPlayerHost,
                usuario_atual: lead.natv_username || null,
                senha_atual: lead.natv_password || null,
                aviso: `Oriente o cliente a entrar 100% pelo método XC ACCOUNT usando Host: ${hdPlayerHost} com o usuário e senha reais.`,
              });
            }
          }
        }

        if (fnName === 'chamar_humano') {
          if (isSupportBot) {
            await pool.query(`UPDATE leads SET needs_human = true, tab = 'suporte' WHERE id = $1`, [lead.id]);
          } else {
            await pool.query(`UPDATE leads SET needs_human = false, tab = 'suporte' WHERE id = $1`, [lead.id]);
          }
          if (activeReseller.support_whatsapp) {
            const digits = String(activeReseller.support_whatsapp).replace(/\D/g, '');
            const supportNumber = digits.length <= 11 ? `55${digits}` : digits;
            const clientPhone = String(lead.phone || '').replace(/@.*$/, '');
            const botLabel = activeReseller.bot_name || 'José';
            const originLabel = isSupportBot ? `${botLabel} Suporte` : `${botLabel} Vendas`;
            const alertMsg = isSupportBot
              ? `🚨 *Atendimento Humano Solicitado (${originLabel})*\n\nCliente: ${lead.name || 'Sem nome'}\nNúmero: ${clientPhone}\nÚltima msg: ${previewMsg}\n\nA IA foi pausada nessa conversa para você assumir.`
              : `🚨 *Ajuda Humana Solicitada (${originLabel})*\n\nCliente: ${lead.name || 'Sem nome'}\nNúmero: ${clientPhone}\nÚltima msg: ${previewMsg}\n\nO ${botLabel} Vendas continua ativo na conversa após sua ajuda.`;
            const sent = await sendWhatsAppText(instance, supportNumber, alertMsg);
            console.log(`📣 [ALERTA HUMANO] Enviado para ${supportNumber} (${originLabel}) | OK: ${sent.ok}`);
          } else {
            console.warn(`⚠️ [ALERTA HUMANO] Revendedor ${activeReseller.id} sem WhatsApp de suporte humano cadastrado.`);
          }
          toolResult = isSupportBot
            ? 'Atendimento transferido para humano e IA pausada no Suporte.'
            : 'Suporte humano notificado no WhatsApp para ajudar, mas você (José Vendas) continua atendendo normalmente na conversa.';
        }

        messagesPayload.push({ role: 'tool', tool_call_id: toolCall.id, content: toolResult });
      }

      // 7. Segunda chamada ao Gemini (fixando o mesmo modelo da 1ª rodada)
      aiRes = await callGeminiWithFallback(apiKey, messagesPayload, tools, aiRes.model);
      aiData = aiRes.data;
      if (!aiRes.ok) {
        console.error('❌ [ERRO API GEMINI - PASSO 7]:', aiRes.status, JSON.stringify(aiData));
      }
      msg = aiData.choices?.[0]?.message;
    }

    let replyText = msg?.content?.trim();

    // Limpa qualquer tag técnica que a IA tente imitar antes de enviar ao WhatsApp
    if (replyText) {
      replyText = replyText
        .replace(/\[(Logo enviado|V[ií]deo tutorial enviado|V[ií]deo DNS enviado|[ÁA]udio de remarketing enviado)[^\]]*\]\s*/gi, '')
        .trim();
    }

    if (!replyText && sentLogoApp) {
      replyText = `Te enviei o ícone do ${sentLogoApp} acima 👆 Pode procurar ele na loja da sua TV, instalar e me mandar uma foto da tela inicial dele?`;
    }

    if (!replyText) {
      console.warn(`⚠️ [REPLY VAZIO] Gemini retornou vazio para ${remoteJid}. Enviando fallback garantido.`);
      replyText = isSupportBot
        ? 'Oi! Recebi sua mensagem 😊 Pode me informar o seu usuário ou o que está acontecendo na tela pra eu te ajudar agora?'
        : !lead.natv_username
          ? 'Olá! Seja muito bem-vindo! 😊 Posso liberar um teste grátis de 1 hora pra você conhecer nossos canais, filmes e séries. Qual é a marca da sua TV ou aparelho?'
          : 'Oi! Recebi sua mensagem por aqui 😊 Me diz como posso te ajudar agora!';
    }

    // TRAVA DURA ANTI-TESTE FICTÍCIO E E-MAIL OBRIGATÓRIO
    if (replyText && !isSupportBot) {
      const looksLikeFakeCreds =
        /teste0*1|123456\b/i.test(replyText) ||
        (!lead.natv_username && /usu[aá]rio\s*:/i.test(replyText) && /senha\s*:/i.test(replyText));

      if (looksLikeFakeCreds) {
        if (!isValidEmail(lead.email)) {
          console.warn(`📧 [TRAVA E-MAIL OBRIGATÓRIO] Bloqueado teste sem e-mail para ${remoteJid}.`);
          replyText = 'Antes de eu liberar o seu teste grátis de 1 hora, me informa por favor o seu melhor e-mail? 😊';
        } else {
          console.warn(`🛡️ [TRAVA ANTI-ALUCINAÇÃO] Bloqueado teste fictício para ${remoteJid}. Gerando teste REAL...`);
          let realData = null;
          if (lead.natv_username && lead.natv_password) {
            realData = {
              ok: true,
              usuario: lead.natv_username,
              senha: lead.natv_password,
              dominio: lead.natv_domain || process.env.XTREAM_HOST || '',
            };
          } else {
            realData = await createNatvTestForLead(activeReseller, lead, lead.email);
          }

          if (realData?.ok) {
            replyText = formatRealTestMessage(activeReseller, lead, realData);
          } else {
            replyText = 'Só um instantinho! Estou finalizando a geração do seu acesso real aqui, já te envio os dados certinhos. 😉';
          }
        }
      }
    }

    if (replyText) {
      const sendRes = await sendWhatsAppWithFallback(instance, remoteJid, fallbackJid, replyText, key);
      if (sendRes.ok) {
        console.log(`6. [ENVIADO COM SUCESSO] Destino: ${sendRes.deliveredTo || remoteJid}`);

        if (shouldDebitBot(activeReseller)) {
          await debitWallet(activeReseller.id, Number(activeReseller.cost_per_reply ?? 0.09), 'reply', `Resposta IA: ${lead.name || lead.phone}`);
        }
        await pool.query(`INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`, [lead.id, replyText]);
        await pool.query('UPDATE leads SET last_message = $1, last_interaction = now() WHERE id = $2', [replyText, lead.id]);
          } else {
        processedMessages.delete(msgId);
        console.error(`❌ [FALHA TOTAL ENVIO] Não foi possível entregar resposta para ${remoteJid} (fallback:${fallbackJid || 'nenhum'})`);
      }
    }
  } finally {
    inFlightMessages.delete(msgId);
  }
}

// ============================================================================
// DECODIFICADOR PROTOBUF NATIVO PARA messages.edited (PeerDataOperation / PlaceholderResend)
// Corrige o bug da Evolution API v2.3.4 onde leads novos de anúncios da Meta (CTWA/@lid)
// chegam reenviados pelo celular em `messages.edited` (`webMessageInfoBytes`) e são
// descartados pela Evolution com "Message duplicated ignored" sem disparar `messages.upsert`.
// ============================================================================
function toProtoBuffer(raw) {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (typeof raw === 'string') {
    const clean = raw.trim();
    return clean ? Buffer.from(clean, 'base64') : null;
  }
  if (raw.type === 'Buffer' && Array.isArray(raw.data)) {
    return Buffer.from(raw.data);
  }
  if (Array.isArray(raw)) {
    return Buffer.from(raw);
  }
  if (typeof raw === 'object') {
    const keys = Object.keys(raw);
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
      const len = Math.max(...keys.map(Number)) + 1;
      const arr = new Uint8Array(len);
      for (const k of keys) arr[Number(k)] = raw[k];
      return Buffer.from(arr);
    }
  }
  return null;
}

function createProtoReader(buf, start = 0, end = buf.length) {
  let pos = start;
  const limit = Math.min(end, buf.length);

  function uint32() {
    let value = 0;
    let shift = 0;
    while (pos < limit) {
      const b = buf[pos++];
      value = value + (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) return value >>> 0;
      shift += 7;
      if (shift > 35) break;
    }
    return value >>> 0;
  }

  function uint64Number() {
    let low = 0;
    let high = 0;
    let i = 0;
    while (pos < limit && i < 10) {
      const b = buf[pos++];
      if (i < 4) {
        low |= (b & 0x7f) << (7 * i);
      } else if (i === 4) {
        low |= (b & 0x0f) << 28;
        high |= (b & 0x70) >> 4;
      } else {
        high |= (b & 0x7f) << (3 + 7 * (i - 5));
      }
      if ((b & 0x80) === 0) break;
      i++;
    }
    return (high >>> 0) * 4294967296 + (low >>> 0);
  }

  function bool() {
    return uint64Number() !== 0;
  }

  function bytes() {
    const len = uint32();
    const s = pos;
    const e = Math.min(limit, pos + len);
    pos = e;
    return buf.subarray(s, e);
  }

  function string() {
    return bytes().toString('utf8');
  }

  function skipType(wireType) {
    if (wireType === 0) {
      while (pos < limit && (buf[pos++] & 0x80) !== 0) {}
    } else if (wireType === 1) {
      pos = Math.min(limit, pos + 8);
    } else if (wireType === 2) {
      const len = uint32();
      pos = Math.min(limit, pos + len);
    } else if (wireType === 5) {
      pos = Math.min(limit, pos + 4);
    } else {
      pos = limit;
    }
  }

  return {
    get pos() {
      return pos;
    },
    limit,
    uint32,
    uint64Number,
    bool,
    bytes,
    string,
    skipType,
  };
}

function decodeProtoMessageKey(sub) {
  const r = createProtoReader(sub);
  const key = {};
  while (r.pos < r.limit) {
    const tag = r.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) key.remoteJid = r.string();
    else if (field === 2 && wire === 0) key.fromMe = r.bool();
    else if (field === 3 && wire === 2) key.id = r.string();
    else if (field === 4 && wire === 2) key.participant = r.string();
    else r.skipType(wire);
  }
  return key;
}

function decodeProtoExternalAdReply(sub) {
  const r = createProtoReader(sub);
  const ext = {};
  while (r.pos < r.limit) {
    const tag = r.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) ext.title = r.string();
    else if (field === 2 && wire === 2) ext.body = r.string();
    else if (field === 5 && wire === 2) ext.sourceType = r.string();
    else if (field === 6 && wire === 2) ext.sourceId = r.string();
    else if (field === 7 && wire === 2) ext.sourceUrl = r.string();
    else r.skipType(wire);
  }
  return ext;
}

function decodeProtoContextInfo(sub) {
  const r = createProtoReader(sub);
  const ctx = {};
  while (r.pos < r.limit) {
    const tag = r.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 2 && wire === 2) ctx.participant = r.string();
    else if (field === 18 && wire === 2) ctx.conversionSource = r.string();
    else if (field === 28 && wire === 2) ctx.externalAdReply = decodeProtoExternalAdReply(r.bytes());
    else if (field === 29 && wire === 2) ctx.entryPointConversionSource = r.string();
    else if (field === 30 && wire === 2) ctx.entryPointConversionApp = r.string();
    else r.skipType(wire);
  }
  return ctx;
}

function decodeProtoMessage(sub, depth = 0) {
  if (depth > 6) return {};
  const r = createProtoReader(sub);
  const msg = {};

  const decodeFutureProof = (b) => {
    const fr = createProtoReader(b);
    const out = {};
    while (fr.pos < fr.limit) {
      const t = fr.uint32();
      if ((t >>> 3) === 1 && (t & 7) === 2) out.message = decodeProtoMessage(fr.bytes(), depth + 1);
      else fr.skipType(t & 7);
    }
    return out;
  };

  while (r.pos < r.limit) {
    const tag = r.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;

    if (field === 1 && wire === 2) {
      msg.conversation = r.string();
    } else if (field === 6 && wire === 2) {
      const er = createProtoReader(r.bytes());
      const ext = {};
      while (er.pos < er.limit) {
        const t = er.uint32();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 1 && w === 2) ext.text = er.string();
        else if (f === 5 && w === 2) ext.description = er.string();
        else if (f === 6 && w === 2) ext.title = er.string();
        else if (f === 17 && w === 2) ext.contextInfo = decodeProtoContextInfo(er.bytes());
        else er.skipType(w);
      }
      msg.extendedTextMessage = ext;
    } else if (field === 3 && wire === 2) {
      const ir = createProtoReader(r.bytes());
      const img = {};
      while (ir.pos < ir.limit) {
        const t = ir.uint32();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 1 && w === 2) img.url = ir.string();
        else if (f === 2 && w === 2) img.mimetype = ir.string();
        else if (f === 3 && w === 2) img.caption = ir.string();
        else if (f === 16 && w === 2) img.jpegThumbnail = ir.bytes().toString('base64');
        else if (f === 17 && w === 2) img.contextInfo = decodeProtoContextInfo(ir.bytes());
        else ir.skipType(w);
      }
      msg.imageMessage = img;
    } else if (field === 8 && wire === 2) {
      const ar = createProtoReader(r.bytes());
      const aud = {};
      while (ar.pos < ar.limit) {
        const t = ar.uint32();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 1 && w === 2) aud.url = ar.string();
        else if (f === 2 && w === 2) aud.mimetype = ar.string();
        else if (f === 5 && w === 0) aud.seconds = ar.uint32();
        else if ((f === 6 || f === 9) && w === 0) aud.ptt = ar.bool();
        else if (f === 17 && w === 2) aud.contextInfo = decodeProtoContextInfo(ar.bytes());
        else ar.skipType(w);
      }
      msg.audioMessage = aud;
    } else if (field === 9 && wire === 2) {
      const vr = createProtoReader(r.bytes());
      const vid = {};
      while (vr.pos < vr.limit) {
        const t = vr.uint32();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 1 && w === 2) vid.url = vr.string();
        else if (f === 2 && w === 2) vid.mimetype = vr.string();
        else if (f === 7 && w === 2) vid.caption = vr.string();
        else if (f === 17 && w === 2) vid.contextInfo = decodeProtoContextInfo(vr.bytes());
        else vr.skipType(w);
      }
      msg.videoMessage = vid;
    } else if (field === 7 && wire === 2) {
      const dr = createProtoReader(r.bytes());
      const doc = {};
      while (dr.pos < dr.limit) {
        const t = dr.uint32();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 2 && w === 2) doc.mimetype = dr.string();
        else if (f === 3 && w === 2) doc.title = dr.string();
        else if (f === 20 && w === 2) doc.caption = dr.string();
        else if (f === 17 && w === 2) doc.contextInfo = decodeProtoContextInfo(dr.bytes());
        else dr.skipType(w);
      }
      msg.documentMessage = doc;
    } else if (field === 26 && wire === 2) {
      r.bytes();
      msg.stickerMessage = {};
    } else if (field === 5 && wire === 2) {
      r.bytes();
      msg.locationMessage = {};
    } else if (field === 18 && wire === 2) {
      r.bytes();
      msg.liveLocationMessage = {};
    } else if (field === 4 && wire === 2) {
      r.bytes();
      msg.contactMessage = {};
    } else if (field === 13 && wire === 2) {
      r.bytes();
      msg.contactsArrayMessage = {};
    } else if (field === 12 && wire === 2) {
      r.bytes();
      msg.protocolMessage = {};
    } else if (field === 29 && wire === 2) {
      const tr = createProtoReader(r.bytes());
      const tpl = {};
      while (tr.pos < tr.limit) {
        const t = tr.uint32();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 1 && w === 2) tpl.selectedId = tr.string();
        else if (f === 2 && w === 2) tpl.selectedDisplayText = tr.string();
        else if (f === 3 && w === 2) tpl.contextInfo = decodeProtoContextInfo(tr.bytes());
        else tr.skipType(w);
      }
      msg.templateButtonReplyMessage = tpl;
    } else if (field === 31 && wire === 2) {
      const dr = createProtoReader(r.bytes());
      const dev = {};
      while (dr.pos < dr.limit) {
        const t = dr.uint32();
        if ((t >>> 3) === 2 && (t & 7) === 2) dev.message = decodeProtoMessage(dr.bytes(), depth + 1);
        else dr.skipType(t & 7);
      }
      msg.deviceSentMessage = dev;
    } else if (field === 37 && wire === 2) {
      msg.viewOnceMessage = decodeFutureProof(r.bytes());
    } else if (field === 39 && wire === 2) {
      const lr = createProtoReader(r.bytes());
      const lst = {};
      while (lr.pos < lr.limit) {
        const t = lr.uint32();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 1 && w === 2) lst.title = lr.string();
        else if (f === 3 && w === 2) {
          const sr = createProtoReader(lr.bytes());
          lst.singleSelectReply = {};
          while (sr.pos < sr.limit) {
            const st = sr.uint32();
            if ((st >>> 3) === 1 && (st & 7) === 2) lst.singleSelectReply.selectedRowId = sr.string();
            else sr.skipType(st & 7);
          }
        } else if (f === 5 && w === 2) lst.description = lr.string();
        else lr.skipType(w);
      }
      msg.listResponseMessage = lst;
    } else if (field === 40 && wire === 2) {
      msg.ephemeralMessage = decodeFutureProof(r.bytes());
    } else if (field === 42 && wire === 2) {
      const br = createProtoReader(r.bytes());
      const bmsg = {};
      while (br.pos < br.limit) {
        const t = br.uint32();
        if ((t >>> 3) === 1 && (t & 7) === 2) bmsg.contentText = br.string();
        else br.skipType(t & 7);
      }
      msg.buttonsMessage = bmsg;
    } else if (field === 43 && wire === 2) {
      const br = createProtoReader(r.bytes());
      const bresp = {};
      while (br.pos < br.limit) {
        const t = br.uint32();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 1 && w === 2) bresp.selectedButtonId = br.string();
        else if (f === 2 && w === 2) bresp.selectedDisplayText = br.string();
        else if (f === 3 && w === 2) bresp.contextInfo = decodeProtoContextInfo(br.bytes());
        else br.skipType(w);
      }
      msg.buttonsResponseMessage = bresp;
    } else if (field === 46 && wire === 2) {
      r.bytes();
      msg.reactionMessage = {};
    } else if (field === 48 && wire === 2) {
      const ir = createProtoReader(r.bytes());
      const inter = {};
      while (ir.pos < ir.limit) {
        const t = ir.uint32();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 1 && w === 2) {
          const br = createProtoReader(ir.bytes());
          inter.body = {};
          while (br.pos < br.limit) {
            const bt = br.uint32();
            if ((bt >>> 3) === 1 && (bt & 7) === 2) inter.body.text = br.string();
            else br.skipType(bt & 7);
          }
        } else if (f === 2 && w === 2) {
          const nr = createProtoReader(ir.bytes());
          inter.nativeFlowResponseMessage = {};
          while (nr.pos < nr.limit) {
            const nt = nr.uint32();
            if ((nt >>> 3) === 2 && (nt & 7) === 2) inter.nativeFlowResponseMessage.paramsJson = nr.string();
            else nr.skipType(nt & 7);
          }
        } else if (f === 15 && w === 2) {
          inter.contextInfo = decodeProtoContextInfo(ir.bytes());
        } else {
          ir.skipType(w);
        }
      }
      msg.interactiveResponseMessage = inter;
    } else if (field === 53 && wire === 2) {
      msg.documentWithCaptionMessage = decodeFutureProof(r.bytes());
    } else if (field === 55 && wire === 2) {
      msg.viewOnceMessageV2 = decodeFutureProof(r.bytes());
    } else if (field === 58 && wire === 2) {
      msg.editedMessage = decodeFutureProof(r.bytes());
    } else if (field === 59 && wire === 2) {
      msg.viewOnceMessageV2Extension = decodeFutureProof(r.bytes());
    } else {
      r.skipType(wire);
    }
  }
  return msg;
}

function decodeWebMessageInfoBytes(rawBytes) {
  try {
    const buf = toProtoBuffer(rawBytes);
    if (!buf || buf.length < 4) return null;
    const r = createProtoReader(buf);
    const out = {};
    while (r.pos < r.limit) {
      const tag = r.uint32();
      const field = tag >>> 3;
      const wire = tag & 7;
      if (field === 1 && wire === 2) out.key = decodeProtoMessageKey(r.bytes());
      else if (field === 2 && wire === 2) out.message = decodeProtoMessage(r.bytes());
      else if (field === 3 && wire === 0) out.messageTimestamp = r.uint64Number();
      else if (field === 5 && wire === 2) out.participant = r.string();
      else if (field === 19 && wire === 2) out.pushName = r.string();
      else r.skipType(wire);
    }
    return out.key?.remoteJid && out.message ? out : null;
  } catch (err) {
    console.warn('⚠️ [PROTO DECODE] Falha ao decodificar webMessageInfoBytes:', err.message);
    return null;
  }
}

function extractPlaceholderResendMessages(item) {
  if (!item || typeof item !== 'object') return [];
  const peerResp =
    item.peerDataOperationRequestResponseMessage ||
    item.protocolMessage?.peerDataOperationRequestResponseMessage ||
    item.message?.protocolMessage?.peerDataOperationRequestResponseMessage;
  const results = peerResp?.peerDataOperationResult;
  if (!Array.isArray(results) || results.length === 0) return [];

  const nowSec = Math.floor(Date.now() / 1000);
  const unpacked = [];

  for (const entry of results) {
    const rawBytes = entry?.placeholderMessageResendResponse?.webMessageInfoBytes;
    if (!rawBytes) continue;
    const decoded = decodeWebMessageInfoBytes(rawBytes);
    if (!decoded || !decoded.key?.id || !decoded.key?.remoteJid) continue;
    if (decoded.key.fromMe) continue;

    // Trava de segurança: só processa mensagens recentes (últimos 30 min), nunca histórico antigo sincronizado
    const ts = Number(decoded.messageTimestamp || 0);
    if (ts > 0 && nowSec - ts > 1800) continue;

    console.log(
      `🔓 [PLACEHOLDER RESEND DECODIFICADO] Lead recuperado em tempo real de messages.edited! De=${decoded.key.remoteJid} | msgId=${decoded.key.id} | nome=${decoded.pushName || '-'}`
    );
    unpacked.push(decoded);
  }

  return unpacked;
}

app.post(['/api/webhooks/evolution', '/api/webhooks/evolution/:event'], async (req, res) => {
  res.sendStatus(200);

  try {
    const body = req.body || {};
    const event = body.event || body.type || req.params?.event || '';
    const eventLower = String(event || '').toLowerCase();
    const instance = body.instance || body.data?.instance || '';
    const items = Array.isArray(body.data)
      ? body.data
      : Array.isArray(body.data?.messages)
        ? body.data.messages
        : [body.data || body];

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;

      // Intercepta pacotes de reenvio do celular (PeerDataOperation / PlaceholderResend) que a Evolution envia em messages.edited
      const resentMsgs = extractPlaceholderResendMessages(item);
      if (resentMsgs.length > 0) {
        for (const msgObj of resentMsgs) {
          await processIncomingEvolutionMessage(body, msgObj, 'messages.upsert', instance);
        }
        continue;
      }

      // Ignora edições comuns de protocolo que não sejam reenvio de mensagem nova
      if (eventLower.includes('messages.edited') || eventLower.includes('messages_edited')) {
        continue;
      }

      await processIncomingEvolutionMessage(body, item, event, instance);
    }
  } catch (err) {
    console.error('❌ ERRO CRÍTICO NO WEBHOOK:', err);
  }
});

// ==========================================
// 7. CHAT AO VIVO, ESTATÍSTICAS (HOJE/ONTEM/7D/30D) E BOTÕES DA GAVETA DE LEADS
// ==========================================
app.get('/api/leads', auth, async (req, res) => {
  const includeArchived = req.query.include_archived === '1' || req.query.include_archived === 'true';
  try {
    const result = await pool.query(
      `SELECT
         id, phone, name, email, last_message, last_interaction, stage, chosen_app,
         natv_username, natv_password, hd_player_mac, needs_human, needs_human AS ai_paused,
         COALESCE(archived, false) AS archived,
         tab, instance_name, test_created_at, created_at,
         CASE
           WHEN COALESCE(instance_name, '') LIKE 'jose_sup_%' THEN 'support'
           ELSE 'sales'
         END AS bot_type
       FROM leads
       WHERE reseller_id = $1
         ${includeArchived ? '' : "AND COALESCE(archived, false) = false AND COALESCE(last_interaction, created_at) >= NOW() - INTERVAL '3 days'"}
       ORDER BY last_interaction DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch {
    res.status(500).json({ error: 'Erro ao carregar conversas' });
  }
});

// Arquivar todas as conversas atuais da aba (sem apagar histórico, DRE ou estatísticas)
app.post('/api/leads/archive-all', auth, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE leads
       SET archived = true
       WHERE reseller_id = $1 AND COALESCE(archived, false) = false`,
      [req.user.id]
    );
    res.json({
      success: true,
      archived_count: result.rowCount || 0,
      message: `${result.rowCount || 0} conversa(s) arquivada(s) da aba.`,
    });
  } catch (err) {
    console.error('❌ [POST /api/leads/archive-all]:', err.message);
    res.status(500).json({ error: 'Erro ao limpar aba de conversas' });
  }
});

// Arquivar ou desarquivar uma conversa individual
app.post('/api/leads/:leadId/archive', auth, async (req, res) => {
  const archived = req.body?.archived !== false;
  try {
    await pool.query(
      'UPDATE leads SET archived = $1 WHERE id = $2 AND reseller_id = $3',
      [archived, req.params.leadId, req.user.id]
    );
    res.json({ success: true, archived });
  } catch (err) {
    console.error('❌ [POST /api/leads/:leadId/archive]:', err.message);
    res.status(500).json({ error: 'Erro ao atualizar arquivamento da conversa' });
  }
});

app.get('/api/leads/stats', auth, async (req, res) => {
  try {
    const rawPeriod = String(
      req.query.period || req.query.range || req.query.filter || 'today'
    ).toLowerCase().trim();
    const customDate = String(req.query.date || '').trim();

    const todayBrStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    const startOfTodayBr = new Date(`${todayBrStr}T00:00:00-03:00`);
    const DAY_MS = 24 * 60 * 60 * 1000;

    let startDate = startOfTodayBr;
    let endDate = new Date(startOfTodayBr.getTime() + DAY_MS);

    if (/^\d{4}-\d{2}-\d{2}$/.test(customDate)) {
      startDate = new Date(`${customDate}T00:00:00-03:00`);
      endDate = new Date(startDate.getTime() + DAY_MS);
    } else if (rawPeriod === 'yesterday' || rawPeriod === 'ontem' || rawPeriod === '1d') {
      startDate = new Date(startOfTodayBr.getTime() - DAY_MS);
      endDate = startOfTodayBr;
    } else if (rawPeriod === '7d' || rawPeriod === 'week' || rawPeriod === '7') {
      startDate = new Date(startOfTodayBr.getTime() - 6 * DAY_MS);
      endDate = new Date(startOfTodayBr.getTime() + DAY_MS);
    } else if (rawPeriod === '30d' || rawPeriod === 'month' || rawPeriod === '30') {
      startDate = new Date(startOfTodayBr.getTime() - 29 * DAY_MS);
      endDate = new Date(startOfTodayBr.getTime() + DAY_MS);
    } else if (rawPeriod === 'all' || rawPeriod === 'total') {
      startDate = new Date('2020-01-01T00:00:00-03:00');
      endDate = new Date(startOfTodayBr.getTime() + DAY_MS);
    }

    const [convResult, testsResult, salesResult] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS conversations
         FROM leads
         WHERE reseller_id = $1
           AND COALESCE(instance_name, '') NOT LIKE 'jose_sup_%'
           AND created_at >= $2
           AND created_at < $3`,
        [req.user.id, startDate, endDate]
      ),
      pool.query(
        `SELECT COUNT(*) AS tests
         FROM leads
         WHERE reseller_id = $1
           AND test_created_at >= $2
           AND test_created_at < $3`,
        [req.user.id, startDate, endDate]
      ),
      pool.query(
        `SELECT COUNT(*) AS sales
         FROM processed_payments
         WHERE reseller_id = $1
           AND lead_id IS NOT NULL
           AND created_at >= $2
           AND created_at < $3`,
        [req.user.id, startDate, endDate]
      ),
    ]);

    const conversations = Number(convResult.rows[0]?.conversations || 0);
    const tests = Number(testsResult.rows[0]?.tests || 0);
    const sales = Number(salesResult.rows[0]?.sales || 0);
    const conversionRate =
      conversations > 0 ? Number(((sales / conversations) * 100).toFixed(1)) : 0;

    console.log(
      `📊 [STATS ${req.user.id.slice(0, 6)} | ${customDate || rawPeriod}] Conversas: ${conversations} | Testes: ${tests} | Vendas: ${sales}`
    );

    res.json({
      period: customDate || rawPeriod,
      conversations_today: conversations,
      tests_today: tests,
      sales_today: sales,
      conversion_rate: conversionRate,
      conversations,
      tests,
      sales,
    });
  } catch (err) {
    console.error('❌ [ERRO /api/leads/stats]:', err.message);
    res.status(500).json({ error: 'Erro ao carregar estatísticas' });
  }
});

app.get('/api/leads/:leadId', auth, async (req, res) => {
  try {
    const leadRes = await pool.query(
      `SELECT id, phone, name, email, last_message, last_interaction, stage, chosen_app, natv_username, natv_password, hd_player_mac, needs_human, needs_human AS ai_paused, tab, test_created_at, created_at
       FROM leads WHERE id = $1 AND reseller_id = $2`,
      [req.params.leadId, req.user.id]
    );
    const lead = leadRes.rows[0];
    if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });
    res.json({
      success: true,
      lead: {
        ...lead,
        whatsapp_link: `https://wa.me/${String(lead.phone || '').replace(/\D/g, '')}`,
      },
    });
  } catch {
    res.status(500).json({ error: 'Erro ao buscar dados do lead' });
  }
});

app.get('/api/leads/:leadId/messages', auth, async (req, res) => {
  try {
    const leadCheck = await pool.query('SELECT id FROM leads WHERE id = $1 AND reseller_id = $2', [req.params.leadId, req.user.id]);
    if (!leadCheck.rows[0]) return res.status(404).json({ error: 'Conversa não encontrada' });

    const msgs = await pool.query(
      'SELECT id, sender, content, content AS text, media_url, created_at FROM messages WHERE lead_id = $1 ORDER BY created_at ASC',
      [req.params.leadId]
    );
    res.json(msgs.rows);
  } catch {
    res.status(500).json({ error: 'Erro ao carregar mensagens' });
  }
});

app.post('/api/leads/:leadId/messages', auth, async (req, res) => {
  const { text } = req.body;
  if (!text?.trim()) return res.status(400).json({ error: 'Digite uma mensagem' });

  try {
    const leadRes = await pool.query('SELECT * FROM leads WHERE id = $1 AND reseller_id = $2', [req.params.leadId, req.user.id]);
    const lead = leadRes.rows[0];
    if (!lead) return res.status(404).json({ error: 'Conversa não encontrada' });

    let instanceName = lead.instance_name;
    if (!instanceName) {
      const instRes = await pool.query(`SELECT instance_name FROM whatsapp_instances WHERE reseller_id = $1 LIMIT 1`, [req.user.id]);
      instanceName = instRes.rows[0]?.instance_name;
    }
    if (!instanceName) return res.status(400).json({ error: 'WhatsApp não conectado' });

    await sendWhatsAppText(instanceName, lead.phone, text.trim());
    const saved = await pool.query(
      `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'human', $2) RETURNING id, sender, content, content AS text, media_url, created_at`,
      [lead.id, text.trim()]
    );
    const isSupportInstance = String(instanceName || '').startsWith('jose_sup_');
    if (isSupportInstance) {
      await pool.query(
        `UPDATE leads SET last_message = $1, last_interaction = now(), archived = false, needs_human = true WHERE id = $2`,
        [text.trim(), lead.id]
      );
    } else {
      await pool.query(
        `UPDATE leads SET last_message = $1, last_interaction = now(), archived = false WHERE id = $2`,
        [text.trim(), lead.id]
      );
    }

    res.json(saved.rows[0]);
  } catch {
    res.status(500).json({ error: 'Erro ao enviar mensagem' });
  }
});

// Alternar IA (Pausar / Reativar / Assumir Conversa)
app.post('/api/leads/:leadId/toggle-ai', auth, async (req, res) => {
  const { pause_ai, needs_human, ai_paused } = req.body || {};
  const paused = Boolean(pause_ai ?? needs_human ?? ai_paused);
  try {
    await pool.query(
      'UPDATE leads SET needs_human = $1 WHERE id = $2 AND reseller_id = $3',
      [paused, req.params.leadId, req.user.id]
    );
    res.json({ success: true, needs_human: paused, ai_paused: paused });
  } catch (err) {
    console.error('❌ [ERRO /toggle-ai]:', err.message);
    res.status(500).json({ error: 'Erro ao alterar status da IA' });
  }
});

// Resetar Lead
app.post('/api/leads/:leadId/reset', auth, async (req, res) => {
  try {
    await pool.query(
      `UPDATE leads
       SET stage = 'NOVO', natv_username = NULL, natv_password = NULL, chosen_app = NULL,
           email = NULL, hd_player_mac = NULL, followup_step = 0, needs_human = false,
           thinking_after_test = false, thinking_followup_sent = false, thinking_marked_at = NULL,
           test_ending_alert_sent = false, test_ended_alert_sent = false
       WHERE id = $1 AND reseller_id = $2`,
      [req.params.leadId, req.user.id]
    );
    res.json({ success: true, message: 'Lead resetado com sucesso!' });
  } catch (err) {
    console.error('❌ [ERRO /reset]:', err.message);
    res.status(500).json({ error: 'Erro ao resetar lead' });
  }
});

// Deletar Lead
app.delete('/api/leads/:leadId', auth, async (req, res) => {
  try {
    const check = await pool.query('SELECT id FROM leads WHERE id = $1 AND reseller_id = $2', [req.params.leadId, req.user.id]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Lead não encontrado' });

    await pool.query('DELETE FROM messages WHERE lead_id = $1', [req.params.leadId]);
    await pool.query('DELETE FROM leads WHERE id = $1 AND reseller_id = $2', [req.params.leadId, req.user.id]);
    res.json({ success: true, message: 'Lead deletado com sucesso!' });
  } catch (err) {
    console.error('❌ [ERRO DELETE /api/leads/:leadId]:', err.message);
    res.status(500).json({ error: 'Erro ao deletar lead' });
  }
});

// Gerar Teste pelo Painel (Gaveta do Lead)
app.post('/api/leads/:leadId/generate-test', auth, async (req, res) => {
  try {
    const leadRes = await pool.query('SELECT * FROM leads WHERE id = $1 AND reseller_id = $2', [req.params.leadId, req.user.id]);
    const lead = leadRes.rows[0];
    if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });

    const resRes = await pool.query('SELECT * FROM resellers WHERE id = $1', [req.user.id]);
    const reseller = resRes.rows[0];
    if (!reseller?.natv_api_key && !isNotifiqueReseller(reseller)) {
      return res.status(400).json({ error: 'Revendedor sem chave NATV/Notifique configurada.' });
    }

    let natvUser = {};
    if (isNotifiqueReseller(reseller)) {
      const ntTest = await createTestViaNotifique(reseller, lead);
      if (!ntTest.ok || !ntTest.username) {
        return res.status(400).json({ error: ntTest.error || 'Erro ao gerar teste no Gestor Notifique.' });
      }
      natvUser = { username: ntTest.username, password: ntTest.password || '', domain: ntTest.domain || '' };
    } else {
      const clientPhone = String(lead.phone || '').replace(/@.*$/, '').replace(/\D/g, '');
      const natvRes = await fetch('https://revenda.pixbot.link/user', {
        method: 'POST',
        headers: { Authorization: `Bearer ${reseller.natv_api_key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ minutes: '60', ...(clientPhone ? { username: clientPhone } : {}) }),
      });
      natvUser = await natvRes.json().catch(() => ({}));

      if (!natvRes.ok || !natvUser.username) {
        return res.status(400).json({ error: natvUser.message || 'Erro ao gerar teste na NATV.' });
      }
    }

    await pool.query(
      `UPDATE leads
       SET stage = 'TESTE',
           natv_username = $1,
           natv_password = $2,
           natv_domain = COALESCE($3, natv_domain),
           followup_step = 0,
           test_created_at = now(),
           test_ending_alert_sent = false,
           test_ended_alert_sent = false,
           thinking_after_test = false,
           thinking_followup_sent = false,
           thinking_marked_at = NULL
       WHERE id = $4`,
      [natvUser.username, natvUser.password || null, natvUser.domain || null, lead.id]
    );

    if (String(lead.chosen_app || '').toUpperCase().replace(/\s+/g, '').includes('MAXPLAYER') && reseller.maxplayer_token) {
      await syncUserToMaxPlayer(reseller, lead, natvUser);
    }

    res.json({
      success: true,
      usuario: natvUser.username,
      senha: natvUser.password || '',
      dominio: natvUser.domain || '',
    });
  } catch (err) {
    console.error('❌ [ERRO /generate-test]:', err.message);
    res.status(500).json({ error: 'Erro interno ao criar teste' });
  }
});

// Adicionar Tempo ao Teste (+1h, +3h, +6h)
app.post('/api/leads/:leadId/add-time', auth, async (req, res) => {
  const hours = Math.min(Math.max(Number(req.body?.hours) || 1, 1), 6);
  try {
    const leadRes = await pool.query('SELECT * FROM leads WHERE id = $1 AND reseller_id = $2', [req.params.leadId, req.user.id]);
    const lead = leadRes.rows[0];
    if (!lead || !lead.natv_username) {
      return res.status(400).json({ error: 'Lead ainda não possui usuário NATV gerado.' });
    }

    const resRes = await pool.query('SELECT natv_api_key FROM resellers WHERE id = $1', [req.user.id]);
    const reseller = resRes.rows[0];
    if (!reseller?.natv_api_key) {
      return res.status(400).json({ error: 'Chave NATV não configurada.' });
    }

    const baseUrl = (process.env.NATV_API_URL || 'https://revenda.pixbot.link').replace(/\/$/, '');
    let natvRes = await fetch(`${baseUrl}/user/extend_test`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reseller.natv_api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username: lead.natv_username, hours }),
    });

    if (!natvRes.ok && natvRes.status === 404) {
      natvRes = await fetch(`${baseUrl}/user/extension`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${reseller.natv_api_key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ username: lead.natv_username, hours }),
      });
    }

    if (!natvRes.ok) {
      const errBody = await natvRes.text().catch(() => '');
      console.error('❌ [NATV EXTENSION]:', natvRes.status, errBody);
      return res.status(400).json({ error: 'A API NATV recusou a extensão de tempo para este usuário.' });
    }

    res.json({ success: true, message: `+${hours}h adicionadas com sucesso!` });
  } catch (err) {
    console.error('❌ [ERRO /add-time]:', err.message);
    res.status(500).json({ error: 'Erro interno ao adicionar tempo' });
  }
});

// ==========================================
// 8. CLIENTES NATV & TABELAS (COM ÍNDICES DE ALTA ESCALA + COLUNA E-MAIL)
// ==========================================
const natvClientsCache = new Map();

app.get('/api/natv/clients', auth, async (req, res) => {
  const userId = req.user.id;
  const cached = natvClientsCache.get(userId);
  if (cached && Date.now() - cached.ts < 65000) return res.json(cached.payload);

  try {
    const r = await pool.query('SELECT name, natv_api_key FROM resellers WHERE id = $1', [userId]);
    const natvKey = r.rows[0]?.natv_api_key;
    const resellerName = String(r.rows[0]?.name || '').trim().toLowerCase();
    if (!natvKey) return res.status(400).json({ error: 'Chave NATV não configurada' });

    const baseUrl = (process.env.NATV_API_URL || 'https://revenda.pixbot.link').replace(/\/$/, '');
    const response = await fetch(`${baseUrl}/report/allusers`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${natvKey}`, 'Content-Type': 'application/json' },
    });
    if (!response.ok) return res.status(400).json({ error: 'Erro ao consultar NATV' });

    const raw = await response.json();
    const list = Array.isArray(raw) ? raw : (raw.data || raw.users || raw.clients || []);

    const activeClients = list
      .filter((c) => {
        const isAtivo = String(c.t || '').trim().toLowerCase() === 'ativo';
        const dono = String(c.r || '').trim().toLowerCase();
        const isMeu = !resellerName || !dono || dono === resellerName;
        return isAtivo && isMeu;
      })
      .map((c, idx) => ({
        id: String(c.i ?? idx),
        username: String(c.u ?? 'Cliente'),
        name: String(c.n || c.u || 'Cliente'),
        exp_date: c.e ?? null,
      }));

    const payload = { total_active: activeClients.length, clients: activeClients };
    natvClientsCache.set(userId, { ts: Date.now(), payload });
    res.json(payload);
  } catch {
    res.status(500).json({ error: 'Erro interno' });
  }
});

async function initFollowupColumns() {
  try {
    await pool.query(`
      ALTER TABLE leads
      ADD COLUMN IF NOT EXISTS email TEXT,
      ADD COLUMN IF NOT EXISTS followup_step INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS last_followup_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS renewal_last_exp TEXT,
      ADD COLUMN IF NOT EXISTS renewal_stage TEXT,
      ADD COLUMN IF NOT EXISTS instance_name TEXT,
      ADD COLUMN IF NOT EXISTS test_created_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS natv_password TEXT,
      ADD COLUMN IF NOT EXISTS natv_domain TEXT,
      ADD COLUMN IF NOT EXISTS hd_player_mac TEXT,
      ADD COLUMN IF NOT EXISTS thinking_after_test BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS thinking_followup_sent BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS thinking_marked_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS test_ending_alert_sent BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS test_ended_alert_sent BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS last_client_message_at TIMESTAMPTZ;
    `);

    // Backfill único de last_client_message_at usando a última mensagem real enviada pelo cliente
    await pool.query(`
      UPDATE leads l
      SET last_client_message_at = COALESCE(
        (SELECT MAX(m.created_at) FROM messages m WHERE m.lead_id = l.id AND m.sender = 'client'),
        l.created_at,
        l.last_interaction
      )
      WHERE l.last_client_message_at IS NULL;
    `);

    // Trava imediata: encerra remarketing de qualquer lead cuja última mensagem do cliente passou de 12h
    await pool.query(`
      UPDATE leads
      SET followup_step = 99,
          thinking_followup_sent = true
      WHERE COALESCE(UPPER(stage), '') <> 'ATIVO'
        AND (COALESCE(followup_step, 0) < 99 OR COALESCE(thinking_followup_sent, false) = false)
        AND COALESCE(last_client_message_at, created_at) < NOW() - INTERVAL '12 hours';
    `);

    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_url TEXT;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS maxplayer_token TEXT;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS support_whatsapp TEXT;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS custom_apps JSONB;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS bot_name TEXT DEFAULT 'José';`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS custom_prices JSONB;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS promo_prices JSONB;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS promo_active BOOLEAN DEFAULT FALSE;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS followup_settings JSONB;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS gestor_provider TEXT;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS gestor_webhook_url TEXT;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS gestor_token TEXT;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS gestor_settings JSONB;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS trial_expires_at TIMESTAMPTZ;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS trial_used BOOLEAN DEFAULT FALSE;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS low_credits_alerted_at TIMESTAMPTZ;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS meta_ads_config JSONB;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS hd_player_host TEXT;`);

    await pool.query(`ALTER TABLE resellers ALTER COLUMN natv_credits TYPE NUMERIC(10,2) USING natv_credits::numeric;`);
    await pool.query(`ALTER TABLE resellers ALTER COLUMN cost_per_reply SET DEFAULT 0.09;`);
    await pool.query(`ALTER TABLE resellers ALTER COLUMN cost_per_test SET DEFAULT 0.30;`);
    await pool.query(`ALTER TABLE resellers ALTER COLUMN cost_per_activation SET DEFAULT 1.50;`);
    await pool.query(`UPDATE resellers SET cost_per_reply = 0.09, cost_per_test = 0.30, cost_per_activation = 1.50;`);
    await pool.query(`ALTER TABLE whatsapp_instances ADD COLUMN IF NOT EXISTS bot_type TEXT DEFAULT 'sales';`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS processed_payments (
        payment_id TEXT PRIMARY KEY,
        reseller_id UUID,
        lead_id UUID,
        created_at TIMESTAMP DEFAULT now()
      );
    `);

    await pool.query(`
      ALTER TABLE processed_payments
      ADD COLUMN IF NOT EXISTS amount NUMERIC(10,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS months INTEGER DEFAULT 1,
      ADD COLUMN IF NOT EXISTS screens INTEGER DEFAULT 1,
      ADD COLUMN IF NOT EXISTS credits_used NUMERIC(10,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS plan_label TEXT;
    `);

    await pool.query(`
      ALTER TABLE resellers
      ADD COLUMN IF NOT EXISTS credit_unit_cost NUMERIC(10,2) DEFAULT 0;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS reseller_expenses (
        id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        reseller_id UUID NOT NULL,
        category TEXT NOT NULL DEFAULT 'ads',
        amount NUMERIC(10,2) NOT NULL,
        description TEXT,
        expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_reseller_expenses_reseller_date
      ON reseller_expenses (reseller_id, expense_date DESC);
    `);

    await pool.query(`CREATE INDEX IF NOT EXISTS idx_leads_reseller_phone ON leads (reseller_id, phone);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_leads_reseller_interaction ON leads (reseller_id, last_interaction DESC);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_leads_reseller_archived ON leads (reseller_id, archived, last_interaction DESC);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_lead_created ON messages (lead_id, created_at DESC);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_processed_payments_reseller_date ON processed_payments (reseller_id, created_at DESC);`);

    console.log('Colunas, tabelas e índices do banco verificados com sucesso.');
  } catch (err) {
    console.error('Erro ao criar colunas/tabelas:', err.message);
  }
}

initFollowupColumns();

// Limpeza automática da aba Conversas: arquiva leads sem interação há mais de 3 dias (sem apagar histórico/DRE/Ranking)
async function runAutoArchiveOldLeads() {
  try {
    const result = await pool.query(
      `UPDATE leads
       SET archived = true
       WHERE COALESCE(archived, false) = false
         AND COALESCE(last_interaction, created_at) < NOW() - INTERVAL '3 days'`
    );
    if (result.rowCount > 0) {
      console.log(`🧹 [AUTO-LIMPEZA 3 DIAS] ${result.rowCount} conversa(s) antiga(s) arquivada(s) da aba.`);
    }
  } catch (err) {
    console.error('❌ [AUTO-LIMPEZA 3 DIAS]:', err.message);
  }
}

setTimeout(runAutoArchiveOldLeads, 10000);
setInterval(runAutoArchiveOldLeads, 60 * 60 * 1000);

// ==========================================
// 9. ROBÔ DE FOLLOW-UP AUTOMÁTICO DE VENDAS + AVISOS DE FIM DE TESTE (45 MIN E 60 MIN)
// ==========================================
function isWithinBrazilBusinessHours() {
  const hourStr = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    hour12: false,
  }).format(new Date());
  const hour = Number(hourStr);
  return hour >= 8 && hour < 22;
}

let testEndingCheckRunning = false;

// Dispara 2 avisos: (1) faltando 15 min (45 min) e (2) no fim do teste (60 min)
async function runTestEndingCallToAction() {
  if (testEndingCheckRunning) return;
  testEndingCheckRunning = true;

  try {
    const resellersRes = await pool.query(
      `SELECT * FROM resellers WHERE COALESCE(bot_active, true) = true`
    );

    for (const reseller of resellersRes.rows) {
      if (!canUseBot(reseller)) continue;

      const mensalEffective = getEffectivePlanPrice(reseller, 1, 1);
      const mensalNormal = getResellerPrices(reseller)[1][1];
      const precoTexto =
        reseller.promo_active && mensalEffective && mensalEffective !== mensalNormal
          ? `R$ ${formatBRL(mensalEffective)} (promoção, de R$ ${formatBRL(mensalNormal)})`
          : `R$ ${formatBRL(mensalNormal)}`;

      // 1) AVISO FALTANDO 15 MINUTOS (entre 45 e 59 min)
      const endingSoonRes = await pool.query(
        `SELECT * FROM leads
         WHERE reseller_id = $1
           AND UPPER(COALESCE(stage, '')) = 'TESTE'
           AND COALESCE(test_ending_alert_sent, false) = false
           AND COALESCE(thinking_after_test, false) = false
           AND COALESCE(needs_human, false) = false
           AND phone IS NOT NULL
           AND test_created_at IS NOT NULL
           AND test_created_at <= NOW() - INTERVAL '45 minutes'
           AND test_created_at > NOW() - INTERVAL '59 minutes'
         ORDER BY test_created_at ASC
         LIMIT 15`,
        [reseller.id]
      );

      for (const lead of endingSoonRes.rows) {
        const instanceName = await resolveSalesInstanceName(reseller.id, lead.instance_name);
        if (!instanceName) continue;

        const firstName =
          lead.name && String(lead.name).trim().toLowerCase() !== 'cliente'
            ? String(lead.name).trim().split(/\s+/)[0]
            : '';

        const ctaMsg =
          `Oi${firstName ? `, ${firstName}` : ''}! ⏰ Passando pra avisar que faltam cerca de *15 minutinhos* pro seu teste grátis encerrar!\n\n` +
          `O que achou da qualidade dos canais, filmes e séries? Se quiser já garantir seu plano (a partir de *${precoTexto}*) pra continuar assistindo sem interromper, me responde aqui que gero seu Pix e libero na hora! 📺✨`;

        const fallbackJid = isPhoneJid(lead.phone) ? phoneToLidCache.get(lead.phone)?.jid || '' : '';
        const sent = await sendWhatsAppWithFallback(instanceName, lead.phone, fallbackJid, ctaMsg);
        if (sent.ok) {
          await pool.query(
            `UPDATE leads SET test_ending_alert_sent = true, last_message = $1, last_interaction = NOW() WHERE id = $2`,
            [ctaMsg, lead.id]
          ).catch(() => {});
          await pool.query(
            `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
            [lead.id, ctaMsg]
          ).catch(() => {});
          console.log(`⏰ [CHAMADA 15 MIN TESTE] Enviada para ${sent.deliveredTo || lead.phone} (lead ${lead.id})`);
        } else {
          console.warn(`⚠️ [CHAMADA 15 MIN TESTE] Falha ao enviar para ${lead.phone} via ${instanceName}`);
        }
        await new Promise((r) => setTimeout(r, 2000));
      }

      // 2) AVISO NO FIM DO TESTE (entre 60 e 90 min)
      const endedNowRes = await pool.query(
        `SELECT * FROM leads
         WHERE reseller_id = $1
           AND UPPER(COALESCE(stage, '')) = 'TESTE'
           AND COALESCE(test_ended_alert_sent, false) = false
           AND COALESCE(thinking_after_test, false) = false
           AND COALESCE(needs_human, false) = false
           AND phone IS NOT NULL
           AND test_created_at IS NOT NULL
           AND test_created_at <= NOW() - INTERVAL '60 minutes'
           AND test_created_at >= NOW() - INTERVAL '90 minutes'
         ORDER BY test_created_at ASC
         LIMIT 15`,
        [reseller.id]
      );

      for (const lead of endedNowRes.rows) {
        const instanceName = await resolveSalesInstanceName(reseller.id, lead.instance_name);
        if (!instanceName) continue;

        const firstName =
          lead.name && String(lead.name).trim().toLowerCase() !== 'cliente'
            ? String(lead.name).trim().split(/\s+/)[0]
            : '';

        const endedMsg =
          `Oi${firstName ? `, ${firstName}` : ''}! 📺 Seu teste grátis de 1 hora acabou de encerrar.\n\n` +
          `O que você achou? Se gostou e quiser continuar assistindo agora mesmo, o plano sai a partir de *${precoTexto}* — só me responder aqui que já gero o Pix e libero seu acesso automaticamente! 🚀`;

        const fallbackJid = isPhoneJid(lead.phone) ? phoneToLidCache.get(lead.phone)?.jid || '' : '';
        const sent = await sendWhatsAppWithFallback(instanceName, lead.phone, fallbackJid, endedMsg);
        if (sent.ok) {
          await pool.query(
            `UPDATE leads SET test_ended_alert_sent = true, last_message = $1, last_interaction = NOW() WHERE id = $2`,
            [endedMsg, lead.id]
          ).catch(() => {});
          await pool.query(
            `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
            [lead.id, endedMsg]
          ).catch(() => {});
          console.log(`🏁 [FIM DO TESTE 60 MIN] Enviado para ${sent.deliveredTo || lead.phone} (lead ${lead.id})`);
        } else {
          console.warn(`⚠️ [FIM DO TESTE 60 MIN] Falha ao enviar para ${lead.phone} via ${instanceName}`);
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  } catch (err) {
    console.error('❌ [ERRO AVISOS DE TESTE]:', err.message);
  } finally {
    testEndingCheckRunning = false;
  }
}

setInterval(runTestEndingCallToAction, 60 * 1000);

let salesFollowupRunning = false;

async function runSalesFollowup() {
  if (salesFollowupRunning || !isWithinBrazilBusinessHours()) return;
  salesFollowupRunning = true;

  try {
    // Trava preventiva a cada ciclo: encerra permanentemente remarketing de leads cuja última mensagem do cliente passou de 12h
    await pool.query(`
      UPDATE leads
      SET followup_step = 99,
          thinking_followup_sent = true
      WHERE COALESCE(UPPER(stage), '') <> 'ATIVO'
        AND (COALESCE(followup_step, 0) < 99 OR COALESCE(thinking_followup_sent, false) = false)
        AND COALESCE(last_client_message_at, created_at) < NOW() - INTERVAL '12 hours'
    `).catch(() => {});

    const resellersRes = await pool.query(
      `SELECT * FROM resellers WHERE COALESCE(bot_active, true) = true`
    );

    const MAX_REMARKETING_HOURS = 12;

    for (const reseller of resellersRes.rows) {
      if (!canUseBot(reseller)) continue;

      const followupCfg = getResellerFollowupSettings(reseller);
      if (!followupCfg.enabled || followupCfg.audience === 'disabled') continue;

      const instRes = await pool.query(
        `SELECT instance_name FROM whatsapp_instances
         WHERE reseller_id = $1 AND COALESCE(bot_type, 'sales') = 'sales'
         ORDER BY updated_at DESC LIMIT 1`,
        [reseller.id]
      );
      const instanceName = instRes.rows[0]?.instance_name;
      if (!instanceName) continue;

      const mensalEffective = getEffectivePlanPrice(reseller, 1, 1);
      const mensalNormal = getResellerPrices(reseller)[1][1];
      const precoTexto =
        reseller.promo_active && mensalEffective && mensalEffective !== mensalNormal
          ? `R$ ${formatBRL(mensalEffective)} (promoção, de R$ ${formatBRL(mensalNormal)})`
          : `R$ ${formatBRL(mensalNormal)}`;

      // 9.1 CONTATO ÚNICO E AMIGÁVEL ESTRITAMENTE DENTRO DE 12H DA ÚLTIMA MENSAGEM DO CLIENTE (entre 6h e 12h)
      const thinkingLeadsRes = await pool.query(
        `SELECT l.*,
                COALESCE(
                  (SELECT MAX(m.created_at) FROM messages m WHERE m.lead_id = l.id AND m.sender = 'client'),
                  l.last_client_message_at,
                  l.created_at
                ) AS real_last_client_at
         FROM leads l
         WHERE l.reseller_id = $1
           AND COALESCE(l.archived, false) = false
           AND COALESCE(l.instance_name, '') NOT LIKE 'jose_sup_%'
           AND COALESCE(UPPER(l.stage), '') <> 'ATIVO'
           AND COALESCE(l.needs_human, false) = false
           AND COALESCE(l.thinking_after_test, false) = true
           AND COALESCE(l.thinking_followup_sent, false) = false
           AND COALESCE(l.last_client_message_at, l.created_at) >= NOW() - INTERVAL '12 hours'
           AND COALESCE(l.thinking_marked_at, l.last_client_message_at, l.created_at) <= NOW() - INTERVAL '6 hours'
           AND COALESCE(
                 (SELECT MAX(m.created_at) FROM messages m WHERE m.lead_id = l.id AND m.sender = 'client'),
                 l.last_client_message_at,
                 l.created_at
               ) >= NOW() - INTERVAL '12 hours'
           AND l.phone IS NOT NULL
         ORDER BY COALESCE(l.thinking_marked_at, l.last_client_message_at) ASC
         LIMIT 10`,
        [reseller.id]
      );

      for (const lead of thinkingLeadsRes.rows) {
        // Dupla verificação em JS: se passou de 12h desde a última mensagem real do cliente, bloqueia e encerra
        const lastClientMs = new Date(lead.real_last_client_at || lead.last_client_message_at || lead.created_at).getTime();
        const hoursSinceClient = (Date.now() - lastClientMs) / 3600000;
        if (!Number.isFinite(hoursSinceClient) || hoursSinceClient >= MAX_REMARKETING_HOURS) {
          await pool.query(`UPDATE leads SET followup_step = 99, thinking_followup_sent = true WHERE id = $1`, [lead.id]).catch(() => {});
          continue;
        }

        const firstName =
          lead.name && String(lead.name).trim().toLowerCase() !== 'cliente'
            ? String(lead.name).trim().split(/\s+/)[0]
            : '';

        const friendlyMsg =
          `Oi${firstName ? `, ${firstName}` : ''}! Tudo bem por aí? 😊\n` +
          `Passando rapidinho e sem pressão só pra saber se você chegou a decidir se quer fechar o plano com a gente (a partir de ${precoTexto}) ou se preferiu deixar pra outro momento.\n` +
          `Se quiser ativar hoje, é só me chamar aqui que libero rapidinho pra você! 📺`;

        const sent = await sendWhatsAppText(instanceName, lead.phone, friendlyMsg);
        if (sent.ok) {
          console.log(`🤝 [FOLLOW-UP <12H VAI PENSAR] Enviado para ${lead.phone} (${hoursSinceClient.toFixed(1)}h desde última msg do cliente)`);
          await pool.query(
            `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
            [lead.id, friendlyMsg]
          ).catch(() => {});
          await pool.query(
            `UPDATE leads
             SET thinking_followup_sent = true,
                 followup_step = 99,
                 last_followup_at = NOW(),
                 last_message = $1,
                 last_interaction = NOW()
             WHERE id = $2`,
            [friendlyMsg, lead.id]
          ).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 4000));
      }

      // 9.2 REMARKETING AUTOMÁTICO NORMAL (ESTRITAMENTE <= 12H DA ÚLTIMA MENSAGEM REAL DO CLIENTE)
      let audienceSql = '';
      if (followupCfg.audience === 'tested_only') {
        audienceSql = `AND UPPER(COALESCE(l.stage, '')) = 'TESTE'`;
      } else if (followupCfg.audience === 'not_tested_only') {
        audienceSql = `AND UPPER(COALESCE(l.stage, '')) <> 'TESTE'`;
      } else if (followupCfg.audience === 'app_only') {
        audienceSql = `AND UPPER(COALESCE(l.stage, '')) <> 'TESTE' AND COALESCE(TRIM(l.chosen_app), '') <> ''`;
      }

      const leadsRes = await pool.query(
        `SELECT l.*,
                COALESCE(
                  (SELECT MAX(m.created_at) FROM messages m WHERE m.lead_id = l.id AND m.sender = 'client'),
                  l.last_client_message_at,
                  l.created_at
                ) AS real_last_client_at
         FROM leads l
         WHERE l.reseller_id = $1
           AND COALESCE(l.archived, false) = false
           AND COALESCE(l.instance_name, '') NOT LIKE 'jose_sup_%'
           AND COALESCE(UPPER(l.stage), '') <> 'ATIVO'
           AND COALESCE(l.needs_human, false) = false
           AND COALESCE(l.thinking_after_test, false) = false
           AND COALESCE(l.followup_step, 0) < 3
           AND l.phone IS NOT NULL
           AND COALESCE(l.last_client_message_at, l.created_at) >= NOW() - INTERVAL '12 hours'
           AND COALESCE(
                 (SELECT MAX(m.created_at) FROM messages m WHERE m.lead_id = l.id AND m.sender = 'client'),
                 l.last_client_message_at,
                 l.created_at
               ) >= NOW() - INTERVAL '12 hours'
           AND (
             (COALESCE(l.followup_step, 0) = 0 AND COALESCE(l.last_client_message_at, l.last_interaction) < NOW() - INTERVAL '2 hours')
             OR (COALESCE(l.followup_step, 0) = 1 AND COALESCE(l.last_followup_at, l.last_client_message_at) < NOW() - INTERVAL '4 hours')
             OR (COALESCE(l.followup_step, 0) = 2 AND COALESCE(l.last_followup_at, l.last_client_message_at) < NOW() - INTERVAL '4 hours')
           )
           ${audienceSql}
         ORDER BY COALESCE(l.last_client_message_at, l.last_interaction) ASC
         LIMIT 10`,
        [reseller.id]
      );

      if (!leadsRes.rows.length) continue;

      for (const lead of leadsRes.rows) {
        // Dupla verificação em JS: NUNCA envia se passou de 12h da última mensagem real do cliente
        const lastClientMs = new Date(lead.real_last_client_at || lead.last_client_message_at || lead.created_at).getTime();
        const hoursSinceClient = (Date.now() - lastClientMs) / 3600000;
        if (!Number.isFinite(hoursSinceClient) || hoursSinceClient >= MAX_REMARKETING_HOURS) {
          await pool.query(`UPDATE leads SET followup_step = 99 WHERE id = $1`, [lead.id]).catch(() => {});
          continue;
        }

        const step = Number(lead.followup_step || 0);
        const isTestedLead = String(lead.stage || '').toUpperCase() === 'TESTE';

        const testedMsgs = [
          `Oi! Passando só pra saber o que achou da qualidade do teste 😊 Quer ativar o plano mensal por ${precoTexto} pra continuar assistindo sem travar?`,
          `Opa! Seu acesso ainda está prontinho por aqui 📺 Se quiser liberar o plano mensal (${precoTexto}), já te mando o Pix e ativo na hora!`,
          `Último toque por aqui 😉 Se decidir ativar hoje o plano mensal por ${precoTexto}, é só me responder que libero em 1 minutinho!`,
        ];
        const notTestedMsgs = [
          `Oi! Vi que conversamos por aqui, mas você ainda não chegou a experimentar o teste grátis de 1 hora 📺 Quer testar agora?`,
          `Opa! Seu teste grátis de 1 hora continua liberado aqui 😉 Me diz qual a marca da sua TV que te ajudo a colocar rapidinho!`,
          `Passando só pra lembrar que você pode testar nossos canais, filmes e séries grátis por 1 hora (planos a partir de ${precoTexto}). Bora testar?`,
        ];

        const textMsg = isTestedLead ? testedMsgs[step] || testedMsgs[0] : notTestedMsgs[step] || notTestedMsgs[0];

        const shouldTryAudio = step === 0;
        const audioFile = shouldTryAudio
          ? resolveRemarketingAudio(lead.reseller_id, isTestedLead, followupCfg.audio_voice)
          : '';

        let sentAsAudio = false;
        let ok = false;
        if (audioFile) {
          sentAsAudio = await sendWhatsAppAudio(instanceName, lead.phone, audioFile);
          ok = sentAsAudio;
        }
        if (!sentAsAudio) {
          const sent = await sendWhatsAppText(instanceName, lead.phone, textMsg);
          ok = Boolean(sent.ok);
        }

        if (ok) {
          const savedContent = sentAsAudio
            ? `[Áudio de remarketing enviado: ${isTestedLead ? 'Já fez teste' : 'Não fez teste'}]`
            : textMsg;
          await pool.query(
            `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
            [lead.id, savedContent]
          );
          await pool.query(
            `UPDATE leads
             SET followup_step = $1, last_followup_at = NOW(), last_message = $2, last_interaction = NOW()
             WHERE id = $3`,
            [step + 1, savedContent, lead.id]
          );
        }

        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  } catch (err) {
    console.error('❌ [ERRO FOLLOW-UP VENDAS]:', err.message);
  } finally {
    salesFollowupRunning = false;
  }
}

setInterval(runSalesFollowup, 10 * 60 * 1000);

// ==========================================
// 10. GESTOR JOSÉ (CLIENTES, IMPORTAÇÃO INOVE/NOTIFIQUE, COBRANÇAS EXCLUSIVAS E RENOVAÇÃO)
// ==========================================
async function initGestorTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS gestor_clients (
        id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        reseller_id UUID NOT NULL,
        natv_username TEXT NOT NULL,
        whatsapp_jns TEXT,
        status TEXT DEFAULT 'PENDENTE',
        client_name TEXT,
        plan_name TEXT,
        plan_price NUMERIC(10,2),
        screens INTEGER DEFAULT 1,
        exp_date TEXT,
        notes TEXT,
        auto_renew_alert BOOLEAN DEFAULT TRUE,
        custom_billing_id TEXT,
        custom_billing_text TEXT,
        renewal_last_exp TEXT,
        renewal_stage TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (reseller_id, natv_username)
      );
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_gestor_clients_reseller
      ON gestor_clients (reseller_id, updated_at DESC);
    `);
  } catch (err) {
    console.error('❌ [GESTOR TABLES]:', err.message);
  }
}
initGestorTables();

const DEFAULT_GESTOR_SETTINGS = {
  send_renewal_alerts: false,
  welcome_message: {
    enabled: true,
    text: 'Pagamento confirmado, {nome}! 🎉 Seu {plano} ({telas} tela(s)) foi ativado automaticamente. Usuário: {usuario} · Vencimento: {vencimento}. Bom entretenimento!',
    image_url: '',
  },
  custom_billings: [], // Modelos de cobrança personalizada criáveis pelo revendedor
  messages: {
    '3d': { enabled: true, text: 'Oi {nome}! Passando para avisar que seu acesso ({usuario}) vence em 3 dias ({vencimento}). Quer já garantir a renovação por R$ {valor}? 📺' },
    '0d': { enabled: true, text: 'Oi {nome}! Seu acesso ({usuario}) vence HOJE ({vencimento}). Me responde aqui se quiser o link Pix de R$ {valor} para continuar assistindo sem pausas! 😊' },
    '-1d': { enabled: true, text: 'Oi {nome}! Seu acesso ({usuario}) venceu ontem ({vencimento}). Se quiser reativar agora por R$ {valor}, é só responder aqui que libero na hora! 🔄' },
    '-3d': { enabled: true, text: 'Opa {nome}! Faz 3 dias que seu acesso ({usuario}) venceu. Ainda quer renovar seu {plano} por R$ {valor}? 📺' },
    '-7d': { enabled: true, text: 'Oi {nome}, tudo bem? Seu acesso ({usuario}) está desativado há 7 dias. Se quiser voltar a assistir hoje por R$ {valor}, é só me chamar! 😉' },
  },
};

function getResellerGestorSettings(reseller) {
  const raw = reseller?.gestor_settings;
  if (!raw || typeof raw !== 'object') return DEFAULT_GESTOR_SETTINGS;
  return {
    send_renewal_alerts: Boolean(raw.send_renewal_alerts),
    welcome_message: {
      ...DEFAULT_GESTOR_SETTINGS.welcome_message,
      ...(raw.welcome_message || {}),
    },
    custom_billings: Array.isArray(raw.custom_billings) ? raw.custom_billings : [],
    messages: {
      '3d': { ...DEFAULT_GESTOR_SETTINGS.messages['3d'], ...(raw.messages?.['3d'] || {}) },
      '0d': { ...DEFAULT_GESTOR_SETTINGS.messages['0d'], ...(raw.messages?.['0d'] || {}) },
      '-1d': { ...DEFAULT_GESTOR_SETTINGS.messages['-1d'], ...(raw.messages?.['-1d'] || {}) },
      '-3d': { ...DEFAULT_GESTOR_SETTINGS.messages['-3d'], ...(raw.messages?.['-3d'] || {}) },
      '-7d': { ...DEFAULT_GESTOR_SETTINGS.messages['-7d'], ...(raw.messages?.['-7d'] || {}) },
    },
  };
}

function renderGestorTemplate(template, vars = {}) {
  return String(template || '').replace(/\{(\w+)\}/g, (_, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
  );
}

function normalizeWhatsappJid(rawPhone) {
  const digits = String(rawPhone || '').replace(/@.*$/, '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  const full = digits.length <= 11 ? `55${digits}` : digits;
  return `${full}@s.whatsapp.net`;
}

// 10.1 Listar clientes do Gestor José
app.get('/api/gestor/clientes', auth, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT * FROM gestor_clients WHERE reseller_id = $1 ORDER BY updated_at DESC`,
      [req.user.id]
    );
    res.json({ clientes: r.rows });
  } catch (err) {
    console.error('❌ [GET /api/gestor/clientes]:', err.message);
    res.status(500).json({ error: 'Erro ao carregar clientes do gestor.' });
  }
});

// 10.2 Salvar/editar ficha de cliente (incluindo cobrança personalizada exclusiva)
app.post('/api/gestor/cliente', auth, async (req, res) => {
  const {
    natv_username,
    whatsapp,
    client_name,
    plan_name,
    plan_price,
    screens,
    notes,
    auto_renew_alert,
    custom_billing_id,
    custom_billing_text,
  } = req.body || {};

  const username = String(natv_username || '').trim();
  if (!username) return res.status(400).json({ error: 'Usuário NATV obrigatório.' });

  const jid = normalizeWhatsappJid(whatsapp);
  const status = jid ? 'MANUAL' : 'PENDENTE';
  const parsedPrice =
    plan_price !== '' && plan_price !== null && plan_price !== undefined
      ? Number(String(plan_price).replace(',', '.'))
      : null;

  try {
    await pool.query(
      `INSERT INTO gestor_clients
         (reseller_id, natv_username, whatsapp_jns, status, client_name, plan_name, plan_price, screens, notes, auto_renew_alert, custom_billing_id, custom_billing_text, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
       ON CONFLICT (reseller_id, natv_username) DO UPDATE SET
         whatsapp_jns = EXCLUDED.whatsapp_jns,
         status = CASE WHEN EXCLUDED.whatsapp_jns IS NOT NULL THEN 'MANUAL' ELSE 'PENDENTE' END,
         client_name = EXCLUDED.client_name,
         plan_name = EXCLUDED.plan_name,
         plan_price = EXCLUDED.plan_price,
         screens = EXCLUDED.screens,
         notes = EXCLUDED.notes,
         auto_renew_alert = EXCLUDED.auto_renew_alert,
         custom_billing_id = COALESCE(EXCLUDED.custom_billing_id, gestor_clients.custom_billing_id),
         custom_billing_text = COALESCE(EXCLUDED.custom_billing_text, gestor_clients.custom_billing_text),
         updated_at = NOW()`,
      [
        req.user.id,
        username,
        jid,
        status,
        client_name ? String(client_name).trim() : null,
        plan_name ? String(plan_name).trim() : null,
        Number.isFinite(parsedPrice) ? parsedPrice : null,
        Math.max(1, Number(screens) || 1),
        notes ? String(notes).trim() : null,
        auto_renew_alert !== false,
        custom_billing_id !== undefined ? custom_billing_id || null : null,
        custom_billing_text !== undefined ? custom_billing_text || null : null,
      ]
    );
    res.json({ success: true, message: 'Ficha do cliente salva com sucesso!' });
  } catch (err) {
    console.error('❌ [POST /api/gestor/cliente]:', err.message);
    res.status(500).json({ error: 'Erro ao salvar ficha do cliente.' });
  }
});

// 10.3 Enviar cobrança personalizada avulsa para um cliente específico (opcionalmente com Pix)
app.post('/api/gestor/cobrar-cliente', auth, async (req, res) => {
  const { natv_username, text, include_pix, months, screens, custom_amount } = req.body || {};
  const username = String(natv_username || '').trim();
  if (!username) return res.status(400).json({ error: 'Informe o usuário do cliente.' });

  try {
    const [resRes, cliRes] = await Promise.all([
      pool.query('SELECT * FROM resellers WHERE id = $1', [req.user.id]),
      pool.query('SELECT * FROM gestor_clients WHERE reseller_id = $1 AND natv_username = $2', [req.user.id, username]),
    ]);
    const reseller = resRes.rows[0];
    const client = cliRes.rows[0];
    if (!client?.whatsapp_jns) {
      return res.status(400).json({ error: 'Este cliente não possui WhatsApp vinculado.' });
    }

    const instRes = await pool.query(
      `SELECT instance_name FROM whatsapp_instances
       WHERE reseller_id = $1
       ORDER BY CASE WHEN COALESCE(bot_type, 'sales') = 'support' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
      [req.user.id]
    );
    const instanceName = instRes.rows[0]?.instance_name;
    if (!instanceName) return res.status(400).json({ error: 'WhatsApp não conectado.' });

    const valorNum = Number(String(custom_amount ?? client.plan_price ?? 29.9).replace(',', '.'));
    const expBr = client.exp_date
      ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(new Date(String(client.exp_date).replace(' ', 'T')))
      : 'em breve';

    let finalMsg = renderGestorTemplate(
      text || client.custom_billing_text || 'Oi {nome}! Passando para lembrar da renovação do seu plano ({usuario}) no valor de R$ {valor}.',
      {
        nome: client.client_name || 'Cliente',
        usuario: client.natv_username,
        vencimento: expBr,
        plano: client.plan_name || 'Plano Mensal',
        valor: formatBRL(valorNum),
        telas: client.screens || 1,
      }
    );

    if (include_pix && reseller?.mp_access_token && Number.isFinite(valorNum) && valorNum > 0) {
      const leadRes = await pool.query(
        'SELECT id, email FROM leads WHERE reseller_id = $1 AND LOWER(natv_username) = LOWER($2) LIMIT 1',
        [req.user.id, username]
      );
      const leadId = leadRes.rows[0]?.id || username;
      const payerEmail = isValidEmail(leadRes.rows[0]?.email) ? leadRes.rows[0].email : `${username}@cliente.com`;
      const m = Number(months) || 1;
      const s = Number(screens) || client.screens || 1;

      const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${reseller.mp_access_token}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': `gestor-${username}-${Date.now()}`,
        },
        body: JSON.stringify({
          transaction_amount: valorNum,
          description: `Renovação ${m}m (${s} tela(s)) - ${username}`,
          payment_method_id: 'pix',
          payer: { email: payerEmail },
          external_reference: `${leadId}|${m}|${s}`,
          notification_url: `${BASE_URL}/api/webhooks/mp-reseller/${reseller.id}`,
        }),
      });
      const payment = await mpRes.json().catch(() => ({}));
      const txData = payment.point_of_interaction?.transaction_data;
      if (txData?.qr_code) {
        const pixUrl = savePixPage({
          paymentId: payment.id,
          resellerId: reseller.id,
          qrCode: txData.qr_code,
          qrCodeBase64: txData.qr_code_base64 || '',
          amount: valorNum,
          description: `Renovação ${client.plan_name || 'Plano'} (${s} tela(s))`,
        });
        finalMsg += `\n\n💳 Link Pix 1-clique:\n${pixUrl}`;
      }
    }

    const sent = await sendWhatsAppText(instanceName, client.whatsapp_jns, finalMsg);
    if (!sent.ok) return res.status(500).json({ error: 'Falha ao enviar mensagem no WhatsApp.' });

    res.json({ success: true, message: 'Cobrança enviada com sucesso!' });
  } catch (err) {
    console.error('❌ [POST /api/gestor/cobrar-cliente]:', err.message);
    res.status(500).json({ error: 'Erro interno ao enviar cobrança.' });
  }
});

// 10.4 Sincronizar APENAS clientes com plano ATIVO da NATV (mantém exatamente os ativos e limpa excedentes)
app.post('/api/gestor/sincronizar', auth, async (req, res) => {
  console.log('🔄 [SYNC GESTOR] Iniciado para reseller:', req.user.id);
  try {
    const r = await pool.query('SELECT name, natv_api_key FROM resellers WHERE id = $1', [req.user.id]);
    const natvKey = r.rows[0]?.natv_api_key;
    const resellerName = String(r.rows[0]?.name || '').trim().toLowerCase();
    if (!natvKey) return res.status(400).json({ error: 'Chave NATV não configurada.' });

    const baseUrl = (process.env.NATV_API_URL || 'https://revenda.pixbot.link').replace(/\/$/, '');
    const natvRes = await fetch(`${baseUrl}/report/allusers`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${natvKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15000),
    });

    console.log('📡 [SYNC GESTOR] Status NATV:', natvRes.status);
    if (!natvRes.ok) {
      return res.status(400).json({
        error: `Painel NATV indisponível (status ${natvRes.status}). Aguarde 1 minuto e tente novamente.`,
      });
    }

    const raw = await natvRes.json().catch(() => []);
    const list = Array.isArray(raw) ? raw : raw.data || raw.users || raw.clients || [];
    console.log('📦 [SYNC GESTOR] Total recebido da NATV:', list.length);

    const leadsRes = await pool.query(
      'SELECT phone, name, natv_username FROM leads WHERE reseller_id = $1 AND natv_username IS NOT NULL',
      [req.user.id]
    );
    const leadMap = new Map();
    for (const l of leadsRes.rows) {
      leadMap.set(String(l.natv_username).trim().toLowerCase(), l);
    }

    const activeUsernames = [];
    let synced = 0;
    let linked = 0;

    for (const c of list) {
      const username = String(c.u || '').trim();
      if (!username) continue;
      const dono = String(c.r || '').trim().toLowerCase();
      if (resellerName && dono && dono !== resellerName) continue;

      const isAtivo = String(c.t || '').trim().toLowerCase() === 'ativo';
      if (!isAtivo) continue;

      activeUsernames.push(username.toLowerCase());

      const lead = leadMap.get(username.toLowerCase());
      const jid = normalizeWhatsappJid(lead?.phone) || normalizeWhatsappJid(username);
      const status = jid ? 'AUTOMATICO' : 'PENDENTE';
      if (jid) linked++;

      await pool.query(
        `INSERT INTO gestor_clients (reseller_id, natv_username, whatsapp_jns, status, client_name, screens, exp_date, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
         ON CONFLICT (reseller_id, natv_username) DO UPDATE SET
           whatsapp_jns = COALESCE(gestor_clients.whatsapp_jns, EXCLUDED.whatsapp_jns),
           status = CASE WHEN COALESCE(gestor_clients.whatsapp_jns, EXCLUDED.whatsapp_jns) IS NOT NULL THEN COALESCE(NULLIF(gestor_clients.status, 'PENDENTE'), 'AUTOMATICO') ELSE 'PENDENTE' END,
           client_name = COALESCE(gestor_clients.client_name, EXCLUDED.client_name),
           screens = COALESCE(EXCLUDED.screens, gestor_clients.screens),
           exp_date = EXCLUDED.exp_date,
           updated_at = NOW()`,
        [
          req.user.id,
          username,
          jid,
          status,
          lead?.name || (c.n && c.n !== username ? c.n : null),
          Number(c.c || 1),
          c.e || null,
        ]
      );
      synced++;
    }

    // Mantém no Gestor José exatamente os clientes ativos da NATV (remove excluídos e duplicados órfãos)
    if (activeUsernames.length > 0) {
      await pool.query(
        `DELETE FROM gestor_clients
         WHERE reseller_id = $1 AND LOWER(natv_username) <> ALL($2::text[])`,
        [req.user.id, activeUsernames]
      );
    }

    console.log(`✅ [SYNC GESTOR] Concluído: ${synced} ativos (${linked} vinculados).`);
    res.json({
      success: true,
      message: `${synced} cliente(s) ATIVOS sincronizados da NATV (${linked} com WhatsApp vinculado).`,
    });
  } catch (err) {
    console.error('❌ [POST /api/gestor/sincronizar]:', err.message, err.cause || '');
    res.status(500).json({ error: 'Erro ao sincronizar clientes com a NATV.' });
  }
});

// 10.5 Importar e cruzar clientes do Gestor Inove ou Notifique sem duplicidade (por usuário e telefone)
app.post('/api/gestor/importar', auth, async (req, res) => {
  const provider = String(req.body?.provider || 'inove').trim().toLowerCase();
  const token = String(req.body?.token || '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .trim();
  const workspaceId = extractInoveWorkspaceId(req.body?.workspace_id || '');

  if (!token) return res.status(400).json({ error: 'Informe a API Key / Token.' });
  if (provider === 'inove' && !workspaceId) {
    return res.status(400).json({ error: 'Informe o Workspace ID do Gestor Inove.' });
  }

  try {
    let externalClients = [];

    if (provider === 'inove') {
      let page = 1;
      while (page <= 30) {
        const resp = await fetch(
          `${INOVE_API_BASE}/workspaces/${encodeURIComponent(workspaceId)}/clients?page=${page}&limit=100`,
          { method: 'GET', headers: { Authorization: `Bearer ${token}` } }
        );
        if (!resp.ok) {
          const errTxt = await resp.text().catch(() => '');
          console.error('❌ [IMPORTAR INOVE]:', resp.status, errTxt.slice(0, 300));
          return res.status(400).json({
            error: `Gestor Inove recusou (status ${resp.status}): ${errTxt.slice(0, 120) || 'Confira Workspace ID e API Key.'}`,
          });
        }
        const json = await resp.json().catch(() => ({}));
        const batch = Array.isArray(json) ? json : json.data || json.clients || [];
        if (!batch.length) break;
        externalClients.push(...batch);
        if (batch.length < 100) break;
        page++;
      }
    } else if (provider === 'notifique') {
      const resp = await fetch(`${NOTIFIQUE_API_BASE}/clientes`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) {
        return res.status(400).json({ error: `Notifique recusou a importação (status ${resp.status}).` });
      }
      const json = await resp.json().catch(() => ({}));
      externalClients = Array.isArray(json) ? json : json.clientes || json.data || [];
    } else {
      return res.status(400).json({ error: 'Provedor inválido.' });
    }

    // Carrega base atual do Gestor José para cruzar por usuário OU pelos últimos 8 dígitos do WhatsApp
    const existingRes = await pool.query(
      'SELECT id, natv_username, whatsapp_jns FROM gestor_clients WHERE reseller_id = $1',
      [req.user.id]
    );
    const byUser = new Map();
    const byPhone8 = new Map();
    for (const row of existingRes.rows) {
      byUser.set(String(row.natv_username).trim().toLowerCase(), row);
      const digits = String(row.whatsapp_jns || '').replace(/@.*$/, '').replace(/\D/g, '');
      if (digits.length >= 8) byPhone8.set(digits.slice(-8), row);
    }

    let updated = 0;
    let added = 0;

    for (const c of externalClients) {
      const username = String(c.username || c.externalId || c.login || c.usuario || '').trim();
      const rawPhone = c.fullPhone || c.phone || c.whats || c.whatsapp || '';
      const jid = normalizeWhatsappJid(rawPhone);
      const phoneDigits = jid ? jid.replace('@s.whatsapp.net', '') : '';
      const finalUser = username || phoneDigits;
      if (!finalUser) continue;

      const clientName = String(c.name || c.nome || '').trim() || null;
      const planName = String(c.planName || c.plan?.name || c.plano || '').trim() || null;
      const rawPrice = c.price ?? c.planPrice ?? c.plan?.price ?? c.valor ?? null;
      const planPrice = rawPrice !== null && rawPrice !== '' ? Number(String(rawPrice).replace(',', '.')) : null;
      const screens = Number(c.screens || c.connections || c.telas || 1) || 1;
      const expDate = c.expiresAt || c.vencimento || null;
      const notes = String(c.notes || c.nota || '').trim() || null;

      const match =
        byUser.get(finalUser.toLowerCase()) ||
        (phoneDigits.length >= 8 ? byPhone8.get(phoneDigits.slice(-8)) : null);

      if (match) {
        await pool.query(
          `UPDATE gestor_clients SET
             whatsapp_jns = COALESCE($1, whatsapp_jns),
             status = CASE WHEN COALESCE($1, whatsapp_jns) IS NOT NULL THEN 'AUTOMATICO' ELSE status END,
             client_name = COALESCE($2, client_name),
             plan_name = COALESCE($3, plan_name),
             plan_price = COALESCE($4, plan_price),
             screens = COALESCE($5, screens),
             exp_date = COALESCE($6, exp_date),
             notes = COALESCE($7, notes),
             updated_at = NOW()
           WHERE id = $8`,
          [
            jid,
            clientName,
            planName,
            Number.isFinite(planPrice) ? planPrice : null,
            screens,
            expDate ? String(expDate) : null,
            notes,
            match.id,
          ]
        );
        updated++;
      } else {
        const ins = await pool.query(
          `INSERT INTO gestor_clients
             (reseller_id, natv_username, whatsapp_jns, status, client_name, plan_name, plan_price, screens, exp_date, notes, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
           ON CONFLICT (reseller_id, natv_username) DO NOTHING
           RETURNING id, natv_username, whatsapp_jns`,
          [
            req.user.id,
            finalUser,
            jid,
            jid ? 'AUTOMATICO' : 'PENDENTE',
            clientName,
            planName,
            Number.isFinite(planPrice) ? planPrice : null,
            screens,
            expDate ? String(expDate) : null,
            notes,
          ]
        );
        if (ins.rows[0]) {
          byUser.set(finalUser.toLowerCase(), ins.rows[0]);
          if (phoneDigits.length >= 8) byPhone8.set(phoneDigits.slice(-8), ins.rows[0]);
          added++;
        }
      }
    }

    res.json({
      success: true,
      updated,
      added,
      message: `Cruzamento concluído (${provider.toUpperCase()}): ${updated} atualizados sem duplicar e ${added} novos adicionados!`,
    });
  } catch (err) {
    console.error('❌ [POST /api/gestor/importar]:', err.message);
    res.status(500).json({ error: 'Erro interno ao importar clientes.' });
  }
});

// 10.6 Configurações de mensagens e imagem de boas-vindas
app.get('/api/gestor/settings', auth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT gestor_provider, gestor_settings FROM resellers WHERE id = $1',
      [req.user.id]
    );
    res.json({
      provider: r.rows[0]?.gestor_provider || 'native',
      settings: getResellerGestorSettings(r.rows[0]),
    });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar configurações do Gestor José.' });
  }
});

app.post('/api/gestor/settings', auth, async (req, res) => {
  const raw = req.body?.settings || req.body || {};
  try {
    const cur = await pool.query('SELECT gestor_settings FROM resellers WHERE id = $1', [req.user.id]);
    const prev = getResellerGestorSettings(cur.rows[0]);
    const merged = {
      ...prev,
      ...raw,
      welcome_message: { ...prev.welcome_message, ...(raw.welcome_message || {}) },
      messages: { ...prev.messages, ...(raw.messages || {}) },
      custom_billings: Array.isArray(raw.custom_billings) ? raw.custom_billings : prev.custom_billings,
    };
    await pool.query('UPDATE resellers SET gestor_settings = $1 WHERE id = $2', [
      JSON.stringify(merged),
      req.user.id,
    ]);
    res.json({ success: true, settings: merged });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar configurações do Gestor José.' });
  }
});

app.post('/api/gestor/upload-image', auth, (req, res) => {
  const { image_base64 } = req.body || {};
  if (!image_base64 || typeof image_base64 !== 'string') {
    return res.status(400).json({ error: 'Envie uma imagem válida em base64.' });
  }
  try {
    const match = image_base64.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
    const ext = match ? (match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase()) : 'jpg';
    const cleanB64 = match ? match[2] : image_base64;
    const buffer = Buffer.from(cleanB64, 'base64');
    if (buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Imagem muito grande (máx. 5 MB).' });
    }
    const fileName = `welcome_${req.user.id.slice(0, 8)}_${Date.now()}.${ext}`;
    fs.writeFileSync(path.join(UPLOADS_DIR, fileName), buffer);
    const url = `${BASE_URL}/uploads/${fileName}`;
    res.json({
      success: true,
      url,
      image_url: url,
      size_kb: Math.round(buffer.length / 1024),
    });
  } catch (err) {
    console.error('❌ [UPLOAD IMAGEM GESTOR]:', err.message);
    res.status(500).json({ error: 'Erro ao salvar imagem.' });
  }
});

app.delete('/api/gestor/upload-image', auth, async (req, res) => {
  try {
    const cur = await pool.query('SELECT gestor_settings FROM resellers WHERE id = $1', [req.user.id]);
    const prev = getResellerGestorSettings(cur.rows[0]);
    const oldUrl = prev.welcome_message?.image_url || '';
    if (oldUrl.includes('/uploads/')) {
      const safeName = path.basename(oldUrl);
      const filePath = path.join(UPLOADS_DIR, safeName);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Erro ao remover imagem.' });
  }
});

// 10.7 Robô de avisos de vencimento (usa os 5 estágios: 3d, 0d, -1d, -3d, -7d + mensagem exclusiva do cliente)
let renewalFollowupRunning = false;

async function runRenewalFollowup() {
  if (renewalFollowupRunning || !isWithinBrazilBusinessHours()) return;
  renewalFollowupRunning = true;

  try {
    const resellersRes = await pool.query(
      `SELECT * FROM resellers
       WHERE COALESCE(bot_active, true) = true
         AND natv_api_key IS NOT NULL
         AND TRIM(natv_api_key) <> ''`
    );

    const baseUrl = (process.env.NATV_API_URL || 'https://revenda.pixbot.link').replace(/\/$/, '');

    for (const reseller of resellersRes.rows) {
      if (!canUseBot(reseller)) continue;
      if (reseller.gestor_provider && reseller.gestor_provider !== 'native') continue;

      const gestorCfg = getResellerGestorSettings(reseller);
      if (!gestorCfg.send_renewal_alerts) continue;

      const instRes = await pool.query(
        `SELECT instance_name FROM whatsapp_instances
         WHERE reseller_id = $1
         ORDER BY CASE WHEN COALESCE(bot_type, 'sales') = 'support' THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 1`,
        [reseller.id]
      );
      const instanceName = instRes.rows[0]?.instance_name;
      if (!instanceName) continue;

      const natvRes = await fetch(`${baseUrl}/report/allusers`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${reseller.natv_api_key}`, 'Content-Type': 'application/json' },
      }).catch(() => null);
      if (!natvRes || !natvRes.ok) continue;

      const raw = await natvRes.json().catch(() => []);
      const natvList = Array.isArray(raw) ? raw : raw.data || raw.users || raw.clients || [];
      const mensalVal = formatBRL(getEffectivePlanPrice(reseller, 1, 1) || 29.9);

      for (const c of natvList) {
        if (!c?.u || !c?.e) continue;
        const expMs = Date.parse(String(c.e).replace(' ', 'T'));
        if (Number.isNaN(expMs)) continue;

        const diffDays = Math.floor((expMs - Date.now()) / (24 * 60 * 60 * 1000));
        const stageMap = { 3: '3d', 0: '0d', '-1': '-1d', '-3': '-3d', '-7': '-7d' };
        const stageKey = stageMap[String(diffDays)];
        if (!stageKey) continue;

        const stageCfg = gestorCfg.messages?.[stageKey];
        if (!stageCfg?.enabled) continue;

        const gcRes = await pool.query(
          `SELECT * FROM gestor_clients WHERE reseller_id = $1 AND LOWER(natv_username) = LOWER($2) LIMIT 1`,
          [reseller.id, String(c.u).trim()]
        );
        const gc = gcRes.rows[0];
        if (!gc?.whatsapp_jns || gc.auto_renew_alert === false) continue;
        if (gc.renewal_last_exp === String(c.e) && gc.renewal_stage === stageKey) continue;

        // Prioriza a mensagem exclusiva designada para este cliente, se existir
        const exclusiveTpl =
          gc.custom_billing_text ||
          (gc.custom_billing_id
            ? gestorCfg.custom_billings?.find((b) => b.id === gc.custom_billing_id)?.text
            : '');
        const template = exclusiveTpl || stageCfg.text;
        if (!template) continue;

        const expBr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(new Date(expMs));
        const msg = renderGestorTemplate(template, {
          nome: gc.client_name || c.n || 'Cliente',
          usuario: c.u,
          vencimento: expBr,
          plano: gc.plan_name || 'Plano Mensal',
          valor: gc.plan_price ? formatBRL(gc.plan_price) : mensalVal,
          telas: gc.screens || Number(c.c || 1),
        });

        const sent = await sendWhatsAppText(instanceName, gc.whatsapp_jns, msg);
        if (!sent.ok) continue;

        await pool.query(
          `UPDATE gestor_clients SET renewal_last_exp = $1, renewal_stage = $2, exp_date = $1, updated_at = NOW() WHERE id = $3`,
          [String(c.e), stageKey, gc.id]
        );
        await new Promise((r) => setTimeout(r, 3000));
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
  } catch (err) {
    console.error('❌ [ERRO FOLLOW-UP RENOVAÇÃO]:', err.message);
  } finally {
    renewalFollowupRunning = false;
  }
}

setInterval(runRenewalFollowup, 60 * 60 * 1000);

// ==========================================
// 11. META ADS / CONVERSIONS API (CAPI COM E-MAIL + TELEFONE HASHED)
// ==========================================
function sha256Lower(val) {
  const clean = String(val || '').trim().toLowerCase();
  if (!clean) return undefined;
  return crypto.createHash('sha256').update(clean).digest('hex');
}

async function sendMetaCapiEvent(reseller, eventName, opts = {}) {
  const cfg = reseller?.meta_ads_config;
  const pixelId = String(cfg?.pixel_id || '').trim();
  const accessToken = String(cfg?.capi_token || '').trim();
  if (!pixelId || !accessToken) return;

  const rawPhoneVal = String(opts.lead?.phone || '');
  const rawPhone = rawPhoneVal.endsWith('@lid') ? '' : rawPhoneVal.replace(/@.*$/, '').replace(/\D/g, '');
  const validEmail = isValidEmail(opts.lead?.email) ? String(opts.lead.email).trim().toLowerCase() : '';
  const firstName = String(opts.lead?.name || '').trim().split(/\s+/)[0] || '';

  const payload = {
    data: [
      {
        event_name: eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: opts.eventId || `${eventName}_${Date.now()}`,
        action_source: 'chat',
        user_data: {
          ...(validEmail ? { em: [sha256Lower(validEmail)] } : {}),
          ...(rawPhone ? { ph: [sha256Lower(rawPhone)] } : {}),
          ...(firstName && firstName.toLowerCase() !== 'cliente' ? { fn: [sha256Lower(firstName)] } : {}),
          ...(opts.lead?.id ? { external_id: [sha256Lower(opts.lead.id)] } : {}),
          country: [sha256Lower('br')],
        },
        custom_data: {
          ...(opts.value !== undefined ? { value: Number(opts.value), currency: opts.currency || 'BRL' } : {}),
          ...(opts.customData || {}),
        },
      },
    ],
    ...(cfg?.test_event_code ? { test_event_code: String(cfg.test_event_code).trim() } : {}),
  };

  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(accessToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`⚠️ [META CAPI ${eventName}] Status ${res.status}: ${errText.slice(0, 200)}`);
    } else {
      console.log(`🎯 [META CAPI] Evento ${eventName} enviado para Pixel ${pixelId} (email: ${validEmail ? 'sim' : 'não'})`);
    }
  } catch (err) {
    console.warn(`⚠️ [META CAPI ${eventName}] Erro:`, err.message);
  }
}

app.get('/api/ads/config', auth, async (req, res) => {
  try {
    const r = await pool.query('SELECT meta_ads_config FROM resellers WHERE id = $1', [req.user.id]);
    const cfg = r.rows[0]?.meta_ads_config || {};
    const token = cfg.capi_token || cfg.access_token || '';
    res.json({
      config: {
        ...cfg,
        capi_token: token,
        access_token: token,
        has_token: Boolean(token),
      },
    });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar configuração de Ads.' });
  }
});

app.post('/api/ads/config', auth, async (req, res) => {
  const incoming = req.body?.config || req.body || {};
  try {
    const cur = await pool.query('SELECT meta_ads_config FROM resellers WHERE id = $1', [req.user.id]);
    const prev = cur.rows[0]?.meta_ads_config || {};

    const incomingToken = String(incoming.capi_token || incoming.access_token || incoming.token || '').trim();
    const finalToken = incomingToken || prev.capi_token || prev.access_token || '';

    const merged = {
      ...prev,
      ...incoming,
      pixel_id: String(incoming.pixel_id ?? prev.pixel_id ?? '').trim(),
      capi_token: finalToken,
      access_token: finalToken,
      test_event_code: String(incoming.test_event_code ?? prev.test_event_code ?? '').trim(),
    };

    await pool.query('UPDATE resellers SET meta_ads_config = $1 WHERE id = $2', [
      JSON.stringify(merged),
      req.user.id,
    ]);
    res.json({ success: true, config: merged });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar configuração de Ads.' });
  }
});

// Rota para o botão "Testar evento" no painel Ads
async function handleTestMetaEvent(req, res) {
  try {
    const r = await pool.query('SELECT meta_ads_config FROM resellers WHERE id = $1', [req.user.id]);
    const saved = r.rows[0]?.meta_ads_config || {};
    const body = req.body?.config || req.body || {};

    const pixelId = String(body.pixel_id || saved.pixel_id || '').trim();
    const accessToken = String(body.capi_token || body.access_token || saved.capi_token || saved.access_token || '').trim();
    const testCode = String(body.test_event_code || saved.test_event_code || '').trim();

    if (!pixelId || !accessToken) {
      return res.status(400).json({ error: 'Preencha e salve o ID do Pixel e o Token CAPI antes de testar.' });
    }

    const payload = {
      data: [
        {
          event_name: 'Lead',
          event_time: Math.floor(Date.now() / 1000),
          event_id: `test_${Date.now()}`,
          action_source: 'chat',
          user_data: {
            em: [sha256Lower('teste@josebot.com')],
            ph: [sha256Lower('5551999999999')],
            country: [sha256Lower('br')],
          },
        },
      ],
      ...(testCode ? { test_event_code: testCode } : {}),
    };

    const fbRes = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(accessToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );

    const fbData = await fbRes.json().catch(() => ({}));
    if (!fbRes.ok) {
      const msg = fbData?.error?.message || `Meta recusou o evento (status ${fbRes.status}).`;
      return res.status(400).json({ error: msg });
    }

    res.json({
      success: true,
      message: `Evento de teste enviado com sucesso! (${fbData.events_received || 1} recebido pela Meta)`,
      data: fbData,
    });
  } catch (err) {
    console.error('❌ [TESTE META CAPI]:', err.message);
    res.status(500).json({ error: 'Erro interno ao enviar evento de teste para a Meta.' });
  }
}

app.post('/api/ads/test', auth, handleTestMetaEvent);
app.post('/api/ads/test-event', auth, handleTestMetaEvent);

// ==========================================
// 12. PÁGINA PIX 1-CLIQUE (QR CODE + COPIA E COLA + STATUS AO VIVO)
// ==========================================
const pixPagesStore = new Map();

function savePixPage({ paymentId, resellerId, qrCode, qrCodeBase64, amount, description }) {
  const id = String(paymentId || crypto.randomBytes(8).toString('hex'));
  pixPagesStore.set(id, {
    id,
    resellerId: resellerId || null,
    qrCode,
    qrCodeBase64: qrCodeBase64 || '',
    amount: Number(amount || 0),
    description: description || 'Pagamento Pix',
    approved: false,
    lastCheckAt: 0,
    createdAt: Date.now(),
  });
  setTimeout(() => pixPagesStore.delete(id), 24 * 60 * 60 * 1000);
  return `${BASE_URL}/pix/${encodeURIComponent(id)}`;
}

function markPixPageApproved(paymentId) {
  const entry = pixPagesStore.get(String(paymentId || ''));
  if (entry) entry.approved = true;
}

app.get('/api/pix/:id/status', async (req, res) => {
  const entry = pixPagesStore.get(String(req.params.id || ''));
  if (!entry) return res.status(404).json({ exists: false, approved: false });

  // Plano B: se o webhook do Mercado Pago atrasar ou falhar, consulta diretamente a cada 8s
  if (!entry.approved && entry.resellerId && Date.now() - (entry.lastCheckAt || 0) >= 8000) {
    entry.lastCheckAt = Date.now();
    processResellerPlanPayment(entry.resellerId, entry.id).catch(() => {});
  }

  res.json({ exists: true, approved: Boolean(entry.approved) });
});

app.get('/pix/:id', (req, res) => {
  const entry = pixPagesStore.get(String(req.params.id || ''));
  if (!entry) {
    return res
      .status(404)
      .send('<html><body style="font-family:sans-serif;background:#0b0f14;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center"><div><h2>Link Pix expirado</h2><p>Peça um novo link no WhatsApp.</p></div></body></html>');
  }

  const safeDesc = String(entry.description).replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safeCode = String(entry.qrCode).replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const qrImg = entry.qrCodeBase64
    ? `<img src="data:image/png;base64,${entry.qrCodeBase64}" alt="QR Code Pix" style="width:220px;height:220px;border-radius:12px;background:#fff;padding:10px;margin:14px auto;display:block" />`
    : '';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Pagamento Pix</title>
  <style>
    body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0b0f14;color:#f3f4f6;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px}
    .card{width:100%;max-width:400px;background:#131a22;border:1px solid rgba(255,255,255,.1);border-radius:18px;padding:24px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,.4)}
    .price{font-size:28px;font-weight:700;color:#10b981;margin:8px 0}
    .desc{font-size:14px;color:#9ca3af;margin-bottom:12px}
    .btn{width:100%;padding:14px;border:none;border-radius:12px;background:#10b981;color:#052e16;font-weight:700;font-size:15px;cursor:pointer;margin-top:10px}
    .btn:active{transform:scale(.98)}
    .code{width:100%;box-sizing:border-box;background:#0b0f14;color:#d1d5db;border:1px solid rgba(255,255,255,.12);border-radius:10px;padding:10px;font-size:11px;word-break:break-all;margin-top:12px}
    .ok{display:none;background:rgba(16,185,129,.15);border:1px solid #10b981;color:#6ee7b7;padding:14px;border-radius:12px;margin-top:14px;font-weight:600}
  </style>
</head>
<body>
  <div class="card">
    <h2 style="margin:0 0 6px">Pagamento via Pix</h2>
    <div class="desc">${safeDesc}</div>
    <div class="price">R$ ${formatBRL(entry.amount)}</div>
    ${qrImg}
    <button class="btn" id="copyBtn" onclick="copyPix()">📋 Copiar Código Pix</button>
    <div class="code" id="pixCode">${safeCode}</div>
    <div class="ok" id="paidBox">✅ Pagamento confirmado! Seu acesso já está sendo ativado automaticamente no WhatsApp.</div>
  </div>
  <script>
    function copyPix() {
      const code = document.getElementById('pixCode').innerText;
      navigator.clipboard.writeText(code).then(() => {
        const btn = document.getElementById('copyBtn');
        btn.innerText = '✅ Código Pix Copiado!';
        setTimeout(() => { btn.innerText = '📋 Copiar Código Pix'; }, 3000);
      });
    }
    async function pollStatus() {
      try {
        const r = await fetch('/api/pix/${encodeURIComponent(entry.id)}/status');
        const d = await r.json();
        if (d.approved) {
          document.getElementById('paidBox').style.display = 'block';
          return;
        }
      } catch {}
      setTimeout(pollStatus, 4000);
    }
    pollStatus();
  </script>
</body>
</html>`);
});

// ==========================================
// 13. LIMPEZA AUTOMÁTICA DE FOTOS ANTIGAS DO CHAT (+30 DIAS)
// ==========================================
function cleanOldChatUploads() {
  try {
    const maxAgeMs = 30 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const files = fs.readdirSync(UPLOADS_DIR);
    let removed = 0;

    for (const file of files) {
      if (!file.startsWith('chat_')) continue;
      const fullPath = path.join(UPLOADS_DIR, file);
      const stat = fs.statSync(fullPath);
      if (now - stat.mtimeMs > maxAgeMs) {
        fs.unlinkSync(fullPath);
        removed++;
      }
    }
    if (removed > 0) {
      console.log(`🧹 [LIMPEZA UPLOADS] ${removed} foto(s) antiga(s) removida(s) do disco.`);
    }
  } catch (err) {
    console.error('❌ [LIMPEZA UPLOADS]:', err.message);
  }
}

cleanOldChatUploads();
setInterval(cleanOldChatUploads, 24 * 60 * 60 * 1000);

// ==========================================
// 13.5 MONITOR AUTOMÁTICO DO SERVIDOR NATV (AVISA QUEDA E RETORNO)
// ==========================================
const natvOutageState = {
  isDown: false,
  consecutiveFails: 0,
  downSince: null,
};

async function notifyResellersNatvStatus(isDown, detail = '') {
  try {
    const resellersRes = await pool.query(
      `SELECT id, bot_name, support_whatsapp
       FROM resellers
       WHERE COALESCE(bot_active, true) = true
         AND support_whatsapp IS NOT NULL
         AND TRIM(support_whatsapp) <> ''`
    );

    const horaBr = new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date());

    for (const reseller of resellersRes.rows) {
      const digits = String(reseller.support_whatsapp || '').replace(/\D/g, '');
      if (digits.length < 10) continue;
      const supportNumber = digits.length <= 11 ? `55${digits}` : digits;

      const instRes = await pool.query(
        `SELECT instance_name FROM whatsapp_instances
         WHERE reseller_id = $1
         ORDER BY CASE WHEN COALESCE(bot_type, 'sales') = 'sales' THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 1`,
        [reseller.id]
      );
      const instanceName = instRes.rows[0]?.instance_name;
      if (!instanceName) continue;

      const botLabel = reseller.bot_name || 'José';
      const msg = isDown
        ? `🚨 *Aviso: Servidor NATV Fora do Ar*\n\n` +
          `Detectamos instabilidade no servidor/API da NATV às *${horaBr}* (${detail || 'sem resposta'}).\n\n` +
          `O *${botLabel}* continua respondendo seus clientes, mas novos testes e ativações automáticas dependem do retorno da NATV. Assim que normalizar eu te aviso aqui! 🔄`
        : `✅ *Servidor NATV Normalizado!*\n\n` +
          `A conexão com a API da NATV voltou ao normal às *${horaBr}*.\n\n` +
          `Os testes e ativações automáticas do *${botLabel}* já estão funcionando normalmente! 🚀`;

      const sent = await sendWhatsAppText(instanceName, supportNumber, msg);
      console.log(`📡 [MONITOR NATV] Alerta (${isDown ? 'QUEDA' : 'RETORNO'}) para ${supportNumber} | OK: ${sent.ok}`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  } catch (err) {
    console.error('❌ [MONITOR NATV] Erro ao notificar revendas:', err.message);
  }
}

async function checkNatvServerHealth() {
  const baseUrl = (process.env.NATV_API_URL || 'https://revenda.pixbot.link').replace(/\/$/, '');
  let downNow = false;
  let reason = '';

  try {
    const res = await fetchWithTimeout(baseUrl, { method: 'GET' }, 10000);
    if (res.status >= 500) {
      downNow = true;
      reason = `Erro HTTP ${res.status}`;
    }
  } catch (err) {
    downNow = true;
    reason = err.name === 'AbortError' ? 'Timeout (+10s sem resposta)' : 'Falha de conexão';
  }

  if (downNow) {
    natvOutageState.consecutiveFails += 1;
    console.warn(`⚠️ [MONITOR NATV] Falha ${natvOutageState.consecutiveFails}/2 (${reason})`);

    if (!natvOutageState.isDown && natvOutageState.consecutiveFails >= 2) {
      natvOutageState.isDown = true;
      natvOutageState.downSince = Date.now();
      await notifyResellersNatvStatus(true, reason);
    }
  } else {
    if (natvOutageState.isDown) {
      console.log('✅ [MONITOR NATV] Servidor NATV voltou ao ar!');
      natvOutageState.isDown = false;
      natvOutageState.consecutiveFails = 0;
      natvOutageState.downSince = null;
      await notifyResellersNatvStatus(false);
    } else {
      natvOutageState.consecutiveFails = 0;
    }
  }
}

setInterval(checkNatvServerHealth, 2 * 60 * 1000);

// ==========================================
// 13.6 RANKING DE REVENDAS + PÁGINA SECRETA DO ADMIN
// ==========================================

// 1. API do Ranking de Revendas (para a aba Ranking do app)
app.get('/api/ranking', auth, async (req, res) => {
  try {
    const rawPeriod = String(req.query.period || '30d').toLowerCase().trim();
    const todayBrStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    const startOfTodayBr = new Date(`${todayBrStr}T00:00:00-03:00`);
    const DAY_MS = 24 * 60 * 60 * 1000;

    let startDate = new Date(startOfTodayBr.getTime() - 29 * DAY_MS);
    const endDate = new Date(startOfTodayBr.getTime() + DAY_MS);

    if (rawPeriod === 'today' || rawPeriod === 'hoje') {
      startDate = startOfTodayBr;
    } else if (rawPeriod === '7d' || rawPeriod === 'week') {
      startDate = new Date(startOfTodayBr.getTime() - 6 * DAY_MS);
    } else if (rawPeriod === 'all' || rawPeriod === 'total') {
      startDate = new Date('2020-01-01T00:00:00-03:00');
    }

    const result = await pool.query(
      `WITH sales_cte AS (
         SELECT reseller_id, COUNT(*)::int AS sales
         FROM processed_payments
         WHERE lead_id IS NOT NULL AND created_at >= $1 AND created_at < $2
         GROUP BY reseller_id
       ),
       tests_cte AS (
         SELECT reseller_id, COUNT(*)::int AS tests
         FROM leads
         WHERE test_created_at >= $1 AND test_created_at < $2
         GROUP BY reseller_id
       )
       SELECT
         r.id,
         r.name,
         COALESCE(s.sales, 0) AS sales,
         COALESCE(t.tests, 0) AS tests
       FROM resellers r
       LEFT JOIN sales_cte s ON s.reseller_id = r.id
       LEFT JOIN tests_cte t ON t.reseller_id = r.id
       WHERE COALESCE(s.sales, 0) > 0 OR COALESCE(t.tests, 0) > 0 OR r.id = $3
       ORDER BY COALESCE(s.sales, 0) DESC, COALESCE(t.tests, 0) DESC, r.name ASC
       LIMIT 50`,
      [startDate, endDate, req.user.id]
    );

    const ranking = result.rows.map((row, idx) => {
      const sales = Number(row.sales || 0);
      const tests = Number(row.tests || 0);
      const convTests = tests > 0 ? Number(((sales / tests) * 100).toFixed(1)) : 0;
      return {
        position: idx + 1,
        reseller_id: row.id,
        name: row.name || 'Revenda',
        sales,
        tests,
        conversion_rate: convTests,
        is_me: row.id === req.user.id,
      };
    });

    const myPosition = ranking.find((r) => r.is_me)?.position || null;

    res.json({
      period: rawPeriod,
      my_position: myPosition,
      total_participants: ranking.length,
      ranking,
    });
  } catch (err) {
    console.error('❌ [GET /api/ranking]:', err.message);
    res.status(500).json({ error: 'Erro ao carregar ranking.' });
  }
});

// 2. Página Secreta do Dono (Revendas ativas + Carteiras + Vendas)
app.get('/admin-secreto', async (req, res) => {
  const secretKey = (process.env.ADMIN_SECRET_KEY || 'jose_master_2026').trim();
  const providedKey = String(req.query.key || '').trim();

  if (providedKey !== secretKey) {
    return res
      .status(403)
      .send('<html><body style="background:#0b0f14;color:#ef4444;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh"><h3>🔒 Acesso negado</h3></body></html>');
  }

  try {
    const { rows } = await pool.query(`
      WITH sales_30d AS (
        SELECT reseller_id, COUNT(*)::int AS sales
        FROM processed_payments
        WHERE lead_id IS NOT NULL AND created_at >= NOW() - INTERVAL '30 days'
        GROUP BY reseller_id
      ),
      tests_30d AS (
        SELECT reseller_id, COUNT(*)::int AS tests
        FROM leads
        WHERE test_created_at >= NOW() - INTERVAL '30 days'
        GROUP BY reseller_id
      ),
      wa_inst AS (
        SELECT reseller_id, COUNT(*)::int AS instances
        FROM whatsapp_instances
        GROUP BY reseller_id
      )
      SELECT
        r.id,
        r.name,
        r.email,
        COALESCE(r.wallet_balance, 0) AS wallet_balance,
        COALESCE(r.natv_credits, 0) AS natv_credits,
        COALESCE(r.bot_active, true) AS bot_active,
        r.natv_api_key,
        r.trial_expires_at,
        r.trial_used,
        COALESCE(s.sales, 0) AS sales_30d,
        COALESCE(t.tests, 0) AS tests_30d,
        COALESCE(w.instances, 0) AS wa_instances
      FROM resellers r
      LEFT JOIN sales_30d s ON s.reseller_id = r.id
      LEFT JOIN tests_30d t ON t.reseller_id = r.id
      LEFT JOIN wa_inst w ON w.reseller_id = r.id
      ORDER BY COALESCE(r.wallet_balance, 0) DESC, COALESCE(s.sales, 0) DESC
    `);

    const totalResellers = rows.length;
    const totalWallet = rows.reduce((acc, r) => acc + Number(r.wallet_balance || 0), 0);
    const totalSales30d = rows.reduce((acc, r) => acc + Number(r.sales_30d || 0), 0);
    const activeUsing = rows.filter((r) => Number(r.wa_instances) > 0 && r.bot_active).length;

    const listHtml = rows
      .map((r) => {
        const vip = isVipReseller(r);
        const trial = getTrialStatus(r);
        const badge = vip
          ? '<span class="badge vip">VIP</span>'
          : trial.active
            ? '<span class="badge trial">TRIAL 24H</span>'
            : Number(r.wallet_balance) > 0
              ? '<span class="badge ok">COM SALDO</span>'
              : '<span class="badge off">SEM SALDO</span>';

        const safeName = String(r.name || 'Sem nome').replace(/</g, '&lt;');
        const safeEmail = String(r.email || '').replace(/</g, '&lt;');

        return `
          <div class="row">
            <div class="row-top">
              <div>
                <div class="name">${safeName} ${badge}</div>
                <div class="email">${safeEmail}</div>
              </div>
              <div class="wallet">R$ ${formatBRL(r.wallet_balance)}</div>
            </div>
            <div class="meta">
              <span>Créditos NATV: <b>${Number(r.natv_credits || 0)}</b></span>
              <span>Vendas 30d: <b>${r.sales_30d}</b></span>
              <span>Testes 30d: <b>${r.tests_30d}</b></span>
              <span>WhatsApp: <b>${r.wa_instances > 0 ? '✅' : '❌'}</b></span>
            </div>
          </div>`;
      })
      .join('');

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Painel Master - José</title>
  <style>
    body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0b0f14;color:#f3f4f6;padding:16px}
    .wrap{max-width:720px;margin:0 auto}
    h1{font-size:20px;margin:0 0 14px;color:#eab308}
    .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-bottom:18px}
    .card{background:#131a22;border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:14px}
    .card small{color:#9ca3af;font-size:12px;display:block}
    .card strong{font-size:22px;color:#fff;margin-top:4px;display:block}
    .card.green strong{color:#10b981}
    .row{background:#131a22;border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:12px;margin-bottom:10px}
    .row-top{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}
    .name{font-weight:700;font-size:15px}
    .email{font-size:12px;color:#9ca3af;margin-top:2px}
    .wallet{font-weight:700;font-size:16px;color:#10b981;white-space:nowrap}
    .meta{display:flex;flex-wrap:wrap;gap:10px;margin-top:10px;padding-top:8px;border-top:1px solid rgba(255,255,255,.06);font-size:12px;color:#d1d5db}
    .badge{font-size:10px;padding:2px 6px;border-radius:6px;margin-left:6px;vertical-align:middle}
    .badge.vip{background:#eab308;color:#000}
    .badge.trial{background:#3b82f6;color:#fff}
    .badge.ok{background:#059669;color:#fff}
    .badge.off{background:#374151;color:#9ca3af}
  </style>
</head>
<body>
  <div class="wrap">
    <h1>👑 Painel Secreto — Revendas José</h1>
    <div class="grid">
      <div class="card"><small>Total de Revendas</small><strong>${totalResellers}</strong></div>
      <div class="card"><small>Usando WhatsApp</small><strong>${activeUsing}</strong></div>
      <div class="card green"><small>Total em Carteiras</small><strong>R$ ${formatBRL(totalWallet)}</strong></div>
      <div class="card"><small>Vendas (30 dias)</small><strong>${totalSales30d}</strong></div>
    </div>
    ${listHtml || '<p style="color:#9ca3af">Nenhuma revenda cadastrada.</p>'}
  </div>
</body>
</html>`);
  } catch (err) {
    console.error('❌ [GET /admin-secreto]:', err.message);
    res.status(500).send('Erro ao carregar painel.');
  }
});

// ==========================================
// 13.7 DRE COMPLETO DA REVENDA (VENDAS, CRÉDITOS, ANÚNCIOS, JOSÉ + INFRA, LUCRO E ROAS)
// ==========================================
function formatBrDateISO(dateObj) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dateObj);
}

// 1. Configurar custo unitário do crédito NATV (ex: R$ 8,00)
app.post('/api/dre/config', auth, async (req, res) => {
  const rawCost = String(req.body?.credit_unit_cost ?? '0').replace(',', '.').trim();
  const creditUnitCost = Number(rawCost);
  if (!Number.isFinite(creditUnitCost) || creditUnitCost < 0) {
    return res.status(400).json({ error: 'Informe um custo unitário de crédito válido.' });
  }
  try {
    await pool.query('UPDATE resellers SET credit_unit_cost = $1 WHERE id = $2', [
      creditUnitCost,
      req.user.id,
    ]);
    res.json({ success: true, credit_unit_cost: creditUnitCost });
  } catch (err) {
    console.error('❌ [POST /api/dre/config]:', err.message);
    res.status(500).json({ error: 'Erro ao salvar custo de crédito.' });
  }
});

// 2. Lançar gasto com anúncios (ou outra despesa operacional)
app.post('/api/dre/expenses', auth, async (req, res) => {
  const category = ['ads', 'infra', 'other'].includes(String(req.body?.category || 'ads').toLowerCase())
    ? String(req.body?.category || 'ads').toLowerCase()
    : 'ads';
  const amount = Number(String(req.body?.amount ?? '').replace(',', '.').trim());
  const description = String(req.body?.description || '').trim() || (category === 'ads' ? 'Tráfego / Meta Ads' : 'Despesa');
  const rawDate = String(req.body?.expense_date || '').trim();
  const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : formatBrDateISO(new Date());

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Informe um valor maior que zero.' });
  }

  try {
    const ins = await pool.query(
      `INSERT INTO reseller_expenses (reseller_id, category, amount, description, expense_date)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [req.user.id, category, amount, description, expenseDate]
    );
    res.json({
      success: true,
      expense: { ...ins.rows[0], amount: Number(ins.rows[0].amount) },
    });
  } catch (err) {
    console.error('❌ [POST /api/dre/expenses]:', err.message);
    res.status(500).json({ error: 'Erro ao lançar despesa.' });
  }
});

// 3. Remover um lançamento de despesa
app.delete('/api/dre/expenses/:expenseId', auth, async (req, res) => {
  try {
    await pool.query(
      'DELETE FROM reseller_expenses WHERE id = $1 AND reseller_id = $2',
      [req.params.expenseId, req.user.id]
    );
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Erro ao remover despesa.' });
  }
});

// 4. Consultar DRE completo por período (today | yesterday | 7d | 30d | all | date=YYYY-MM-DD)
app.get('/api/dre', auth, async (req, res) => {
  try {
    const rawPeriod = String(req.query.period || '30d').toLowerCase().trim();
    const customDate = String(req.query.date || '').trim();

    const todayBrStr = formatBrDateISO(new Date());
    const startOfTodayBr = new Date(`${todayBrStr}T00:00:00-03:00`);
    const DAY_MS = 24 * 60 * 60 * 1000;

    let startDate = new Date(startOfTodayBr.getTime() - 29 * DAY_MS);
    let endDate = new Date(startOfTodayBr.getTime() + DAY_MS);
    let startDateStr = formatBrDateISO(startDate);
    let endDateStr = todayBrStr;

    if (/^\d{4}-\d{2}-\d{2}$/.test(customDate)) {
      startDate = new Date(`${customDate}T00:00:00-03:00`);
      endDate = new Date(startDate.getTime() + DAY_MS);
      startDateStr = customDate;
      endDateStr = customDate;
    } else if (rawPeriod === 'today' || rawPeriod === 'hoje') {
      startDate = startOfTodayBr;
      endDate = new Date(startOfTodayBr.getTime() + DAY_MS);
      startDateStr = todayBrStr;
      endDateStr = todayBrStr;
    } else if (rawPeriod === 'yesterday' || rawPeriod === 'ontem') {
      startDate = new Date(startOfTodayBr.getTime() - DAY_MS);
      endDate = startOfTodayBr;
      startDateStr = formatBrDateISO(startDate);
      endDateStr = startDateStr;
    } else if (rawPeriod === '7d' || rawPeriod === 'week') {
      startDate = new Date(startOfTodayBr.getTime() - 6 * DAY_MS);
      endDate = new Date(startOfTodayBr.getTime() + DAY_MS);
      startDateStr = formatBrDateISO(startDate);
      endDateStr = todayBrStr;
    } else if (rawPeriod === 'all' || rawPeriod === 'total') {
      startDate = new Date('2020-01-01T00:00:00-03:00');
      endDate = new Date(startOfTodayBr.getTime() + DAY_MS);
      startDateStr = '2020-01-01';
      endDateStr = todayBrStr;
    }

    const resellerRes = await pool.query(
      'SELECT wallet_balance, credit_unit_cost, custom_prices, natv_api_key, trial_started_at, trial_expires_at, trial_used FROM resellers WHERE id = $1',
      [req.user.id]
    );
    const reseller = resellerRes.rows[0] || {};
    const fallbackPlanPrice = Number(getResellerPrices(reseller)[1][1] || 29.9);

    const [salesAggRes, walletAggRes, walletAllTimeRes, expensesAggRes, salesListRes, expensesListRes] =
      await Promise.all([
        pool.query(
          `SELECT
             COUNT(*)::int AS sales_count,
             COALESCE(SUM(
               CASE
                 WHEN COALESCE(amount, 0) > 0 THEN amount
                 ELSE $4::numeric
               END
             ), 0)::numeric(12,2) AS gross_sales,
             COALESCE(SUM(COALESCE(credits_used, COALESCE(months, 1) * COALESCE(screens, 1))), 0)::numeric(12,2) AS credits_used
           FROM processed_payments
           WHERE reseller_id = $1
             AND lead_id IS NOT NULL
             AND created_at >= $2
             AND created_at < $3`,
          [req.user.id, startDate, endDate, fallbackPlanPrice]
        ),
        pool.query(
          `SELECT
             COALESCE(SUM(CASE WHEN type = 'recharge' THEN amount ELSE 0 END), 0)::numeric(12,2) AS recharged,
             COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE 0 END), 0)::numeric(12,2) AS jose_total,
             COALESCE(SUM(CASE WHEN type = 'debit' AND category = 'reply' THEN amount ELSE 0 END), 0)::numeric(12,2) AS replies,
             COALESCE(SUM(CASE WHEN type = 'debit' AND category = 'test_created' THEN amount ELSE 0 END), 0)::numeric(12,2) AS tests,
             COALESCE(SUM(CASE WHEN type = 'debit' AND category = 'activation' THEN amount ELSE 0 END), 0)::numeric(12,2) AS activations,
             COUNT(*) FILTER (WHERE type = 'debit' AND category = 'reply')::int AS replies_count,
             COUNT(*) FILTER (WHERE type = 'debit' AND category = 'test_created')::int AS tests_count,
             COUNT(*) FILTER (WHERE type = 'debit' AND category = 'activation')::int AS activations_count
           FROM wallet_transactions
           WHERE reseller_id = $1
             AND created_at >= $2
             AND created_at < $3`,
          [req.user.id, startDate, endDate]
        ),
        pool.query(
          `SELECT
             COALESCE(SUM(CASE WHEN type = 'recharge' THEN amount ELSE 0 END), 0)::numeric(12,2) AS total_recharged,
             COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE 0 END), 0)::numeric(12,2) AS total_spent
           FROM wallet_transactions
           WHERE reseller_id = $1`,
          [req.user.id]
        ),
        pool.query(
          `SELECT
             COALESCE(SUM(CASE WHEN category = 'ads' THEN amount ELSE 0 END), 0)::numeric(12,2) AS ad_spend,
             COALESCE(SUM(CASE WHEN category = 'infra' THEN amount ELSE 0 END), 0)::numeric(12,2) AS extra_infra,
             COALESCE(SUM(CASE WHEN category = 'other' THEN amount ELSE 0 END), 0)::numeric(12,2) AS other_expenses
           FROM reseller_expenses
           WHERE reseller_id = $1
             AND expense_date >= $2::date
             AND expense_date <= $3::date`,
          [req.user.id, startDateStr, endDateStr]
        ),
        pool.query(
          `SELECT
             pp.payment_id,
             COALESCE(pp.plan_label, 'Plano') AS plan_label,
             'Venda Pix' AS type,
             (CASE WHEN COALESCE(pp.amount, 0) > 0 THEN pp.amount ELSE $4::numeric END)::numeric(12,2) AS amount,
             COALESCE(pp.months, 1) AS months,
             COALESCE(pp.screens, 1) AS screens,
             pp.created_at,
             l.name AS client_name,
             l.natv_username
           FROM processed_payments pp
           LEFT JOIN leads l ON l.id = pp.lead_id
           WHERE pp.reseller_id = $1
             AND pp.lead_id IS NOT NULL
             AND pp.created_at >= $2
             AND pp.created_at < $3
           ORDER BY pp.created_at DESC
           LIMIT 50`,
          [req.user.id, startDate, endDate, fallbackPlanPrice]
        ),
        pool.query(
          `SELECT id, category, amount, description, expense_date, created_at
           FROM reseller_expenses
           WHERE reseller_id = $1
             AND expense_date >= $2::date
             AND expense_date <= $3::date
           ORDER BY expense_date DESC, created_at DESC
           LIMIT 50`,
          [req.user.id, startDateStr, endDateStr]
        ),
      ]);

    const salesRow = salesAggRes.rows[0] || {};
    const walletRow = walletAggRes.rows[0] || {};
    const allTimeRow = walletAllTimeRes.rows[0] || {};
    const expRow = expensesAggRes.rows[0] || {};

    const creditUnitCost = Number(reseller.credit_unit_cost || 0);
    const grossSales = Number(salesRow.gross_sales || 0);
    const salesCount = Number(salesRow.sales_count || 0);
    const creditsUsed = Number(salesRow.credits_used || 0);
    const creditsCost = Number((creditsUsed * creditUnitCost).toFixed(2));
    const adSpend = Number(expRow.ad_spend || 0);
    const extraInfra = Number(expRow.extra_infra || 0);
    const otherExpenses = Number(expRow.other_expenses || 0);
    const joseCost = Number(walletRow.jose_total || 0);
    const josePlusInfra = Number((joseCost + extraInfra).toFixed(2));

    const totalCosts = Number((creditsCost + adSpend + josePlusInfra + otherExpenses).toFixed(2));
    const netProfit = Number((grossSales - totalCosts).toFixed(2));
    const marginPct = grossSales > 0 ? Number(((netProfit / grossSales) * 100).toFixed(1)) : 0;
    const roas = adSpend > 0 ? Number((grossSales / adSpend).toFixed(2)) : 0;

    res.json({
      period: customDate || rawPeriod,
      range: { start: startDateStr, end: endDateStr },
      wallet: {
        balance: Number(reseller.wallet_balance || 0),
        is_vip: isVipReseller(reseller),
        trial: getTrialStatus(reseller),
        recharged_period: Number(walletRow.recharged || 0),
        total_recharged_all_time: Number(allTimeRow.total_recharged || 0),
        total_spent_all_time: Number(allTimeRow.total_spent || 0),
      },
      dre: {
        gross_sales: grossSales,
        sales_count: salesCount,
        discounts: 0,
        net_revenue: grossSales,
        credits_used: creditsUsed,
        credit_unit_cost: creditUnitCost,
        credits_cost: creditsCost,
        ad_spend: adSpend,
        jose_infra_cost: josePlusInfra,
        other_expenses: otherExpenses,
        total_costs: totalCosts,
        net_profit: netProfit,
        profit_margin_pct: marginPct,
        roas,
        roas_label: `${roas.toFixed(1)}x por real`,
        jose_breakdown: {
          replies: Number(walletRow.replies || 0),
          tests: Number(walletRow.tests || 0),
          activations: Number(walletRow.activations || 0),
          extra_infra: extraInfra,
          replies_count: Number(walletRow.replies_count || 0),
          tests_count: Number(walletRow.tests_count || 0),
          activations_count: Number(walletRow.activations_count || 0),
        },
      },
      sales: salesListRes.rows.map((s) => ({
        ...s,
        amount: Number(s.amount || 0),
      })),
      expenses: expensesListRes.rows.map((e) => ({
        ...e,
        amount: Number(e.amount || 0),
      })),
    });
  } catch (err) {
    console.error('❌ [GET /api/dre]:', err.message);
    res.status(500).json({ error: 'Erro ao calcular DRE da revenda.' });
  }
});

// ==========================================
// 13.8 VARREDURA ATIVA BLINDADA (PLANO B): RECUPERA LEADS META/CTWA SEM WEBHOOK
// ==========================================
const RECOVERY_WINDOW_HOURS = Number(process.env.RECOVERY_WINDOW_HOURS || 48);
const RECOVERY_MIN_AGE_SEC = 150; // dá tempo do fluxo normal (webhook + IA) responder primeiro
let missedSweepRunning = false;
const sweptMessageIds = new Set();

// Limita tentativas por mensagem para nunca entrar em loop de reenvio
const recoveryAttempts = new Map();
function canAttemptRecovery(key, maxAttempts = 8, gapMs = 5 * 60 * 1000) {
  const entry = recoveryAttempts.get(key);
  if (!entry) return true;
  if (entry.n >= maxAttempts) return false;
  return Date.now() - entry.ts >= gapMs;
}
function registerRecoveryAttempt(key) {
  const entry = recoveryAttempts.get(key) || { n: 0, ts: 0 };
  recoveryAttempts.set(key, { n: entry.n + 1, ts: Date.now() });
  if (recoveryAttempts.size > 5000) {
    const first = recoveryAttempts.keys().next().value;
    recoveryAttempts.delete(first);
  }
}

// CAMADA 1 (banco): acha leads cuja ÚLTIMA mensagem é do cliente e ficou sem resposta, e responde automaticamente
let dbRecoveryRunning = false;
async function recoverUnansweredLeadsFromDb(onlyResellerId = null) {
  if (dbRecoveryRunning) return { skipped: true };
  dbRecoveryRunning = true;
  const summary = { found: 0, processed: 0, skipped: 0 };
  try {
    const params = [RECOVERY_WINDOW_HOURS, RECOVERY_MIN_AGE_SEC];
    let resellerFilter = '';
    if (onlyResellerId) {
      params.push(onlyResellerId);
      resellerFilter = 'AND l.reseller_id = $3';
    }
    const { rows } = await pool.query(
      `SELECT l.id AS lead_id, l.phone, l.name, l.instance_name, l.reseller_id,
              r.natv_api_key, r.wallet_balance, r.trial_started_at, r.trial_expires_at, r.trial_used, r.bot_active,
              lm.id AS msg_id, lm.content, lm.created_at
       FROM leads l
       JOIN resellers r ON r.id = l.reseller_id
       JOIN LATERAL (
         SELECT id, sender, content, created_at FROM messages
         WHERE lead_id = l.id ORDER BY created_at DESC LIMIT 1
       ) lm ON true
       WHERE lm.sender = 'client'
         AND lm.created_at >= NOW() - make_interval(hours => $1::int)
         AND lm.created_at <= NOW() - make_interval(secs => $2::int)
         AND COALESCE(r.bot_active, true) = true
         AND COALESCE(l.needs_human, false) = false
         AND COALESCE(l.archived, false) = false
         AND l.phone IS NOT NULL
         AND l.instance_name IS NOT NULL
         ${resellerFilter}
       ORDER BY lm.created_at ASC
       LIMIT 25`,
      params
    );
    summary.found = rows.length;

    for (const r of rows) {
      if (!canUseBot(r)) {
        summary.skipped++;
        continue;
      }
      const attemptKey = `db:${r.lead_id}:${r.msg_id}`;
      if (!canAttemptRecovery(attemptKey) || inFlightMessages.has(attemptKey)) {
        summary.skipped++;
        continue;
      }
      registerRecoveryAttempt(attemptKey);
      inFlightMessages.add(attemptKey);
      try {
        console.log(
          `🛟 [RECUPERAÇÃO BANCO] Lead sem resposta: ${r.name || '-'} | ${r.phone} | msg de ${new Date(r.created_at).toISOString()} | "${String(r.content || '').slice(0, 60)}"`
        );
        const syntheticData = {
          key: { remoteJid: r.phone, id: `recovery_${r.msg_id}`, fromMe: false },
          pushName: r.name || 'Cliente',
          message: { conversation: String(r.content || '').slice(0, 4000) },
        };
        await processIncomingEvolutionMessage(
          { event: 'messages.upsert', instance: r.instance_name, pushName: r.name || 'Cliente', __recovery: true, data: syntheticData },
          syntheticData,
          'messages.upsert',
          r.instance_name
        );
        summary.processed++;
      } catch (err) {
        console.error('❌ [RECUPERAÇÃO BANCO] Erro no lead', r.lead_id, err.message);
      } finally {
        inFlightMessages.delete(attemptKey);
      }
      await new Promise((res) => setTimeout(res, 2500));
    }
  } catch (err) {
    console.error('❌ [RECUPERAÇÃO BANCO]:', err.message);
  } finally {
    dbRecoveryRunning = false;
  }
  return summary;
}

function markMessageSwept(msgId) {
  if (!msgId) return;
  sweptMessageIds.add(msgId);
  setTimeout(() => sweptMessageIds.delete(msgId), 2 * 60 * 60 * 1000);
}

async function runMissedMessagesSweep() {
  if (process.env.DISABLE_MISSED_SWEEP === 'true') return;
  if (missedSweepRunning || !EVOLUTION_URL || !EVOLUTION_KEY) return;
  missedSweepRunning = true;

  try {
    const instRes = await pool.query(`
      SELECT wi.instance_name, wi.reseller_id,
             r.natv_api_key, r.wallet_balance, r.trial_started_at, r.trial_expires_at, r.trial_used, r.bot_active
      FROM whatsapp_instances wi
      JOIN resellers r ON r.id = wi.reseller_id
      WHERE COALESCE(r.bot_active, true) = true
        AND COALESCE(wi.bot_type, 'sales') = 'sales'
    `);

    const nowSec = Math.floor(Date.now() / 1000);

    const extractTs = (m) => {
      const raw = m?.messageTimestamp?.low ?? m?.messageTimestamp ?? 0;
      let ts = Number(raw);
      if (ts > 1e12) ts = Math.floor(ts / 1000);
      return Number.isFinite(ts) ? ts : 0;
    };

    for (const row of instRes.rows) {
      const instanceName = row.instance_name;
      if (!instanceName || !canUseBot(row)) continue;

      try {
        // Pagina para cobrir as últimas ~48h (e não só as 40 mensagens mais recentes)
        const records = [];
        const seenIds = new Set();
        for (let page = 1; page <= 4; page++) {
          const res = await fetchWithTimeout(
            `${EVOLUTION_URL}/chat/findMessages/${instanceName}`,
            {
              method: 'POST',
              headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
              body: JSON.stringify({ where: {}, page, offset: 100 }),
            },
            12000
          );
          if (!res.ok) break;
          const json = await res.json().catch(() => ({}));
          const batch = Array.isArray(json)
            ? json
            : Array.isArray(json?.messages?.records)
              ? json.messages.records
              : Array.isArray(json?.records)
                ? json.records
                : Array.isArray(json?.data)
                  ? json.data
                  : [];
          let added = 0;
          for (const m of batch) {
            const id = m?.key?.id;
            if (!id || seenIds.has(id)) continue;
            seenIds.add(id);
            records.push(m);
            added++;
          }
          if (batch.length < 100 || added === 0) break;
        }

        const latestFromMeByJid = new Map();
        const latestClientByJid = new Map();

        const recordFromMe = (jid, ts) => {
          if (!jid) return;
          const prev = latestFromMeByJid.get(jid) || 0;
          if (ts > prev) latestFromMeByJid.set(jid, ts);
        };

        for (const m of records) {
          const key = m?.key || {};
          const msgId = key.id;
          const rawJid = normalizeWhatsAppJid(key.remoteJid || m.remoteJid || '');
          const altJid = normalizeWhatsAppJid(
            key.remoteJidAlt || key.participantAlt || key.senderPn || m.remoteJidAlt || m.senderPn || ''
          );
          const ts = extractTs(m);

          if (!msgId || !rawJid || !ts) continue;

          if (rawJid.endsWith('@lid') && isPhoneJid(altJid)) {
            rememberLidMapping(rawJid, altJid);
          }

                    if (key.fromMe) {
            const fromMeText = extractIncomingText(unwrapMessageContainer(m), m);
            const isAutoGreeting =
              /^(oi|ol[áa])[\s!.,]*como podemos (te )?ajudar\??$/i.test(String(fromMeText || '').trim());
            if (!isAutoGreeting) {
              recordFromMe(rawJid, ts);
              recordFromMe(altJid, ts);
              const cachedPhone = rawJid.endsWith('@lid') ? lidToPhoneCache.get(rawJid)?.jid : '';
              const cachedLid = isPhoneJid(rawJid) ? phoneToLidCache.get(rawJid)?.jid : '';
              recordFromMe(cachedPhone, ts);
              recordFromMe(cachedLid, ts);
            }
            continue;
          }

          // Ignora eventos vazios/protocolo/stub: eles não podem esconder a mensagem real do cliente
          const msgContainer = unwrapMessageContainer(m);
          const hasRealContent = Boolean(
            extractIncomingText(msgContainer, m) ||
            msgContainer.audioMessage ||
            msgContainer.pttMessage ||
            msgContainer.imageMessage
          );
          if (!hasRealContent) continue;

          const prev = latestClientByJid.get(rawJid);
          if (!prev || ts > prev.ts) {
            latestClientByJid.set(rawJid, { m, ts, rawJid, altJid });
          }
        }

        for (const { m, ts, rawJid, altJid } of latestClientByJid.values()) {
          const msgId = m?.key?.id;
          if (!msgId) continue;
          if (processedMessages.has(msgId) || inFlightMessages.has(msgId) || sweptMessageIds.has(msgId)) continue;

          // Repesca mensagens sem resposta das últimas 48h (mín. 2,5 min para o fluxo normal responder antes)
          const ageSec = nowSec - ts;
          if (ageSec < RECOVERY_MIN_AGE_SEC || ageSec > RECOVERY_WINDOW_HOURS * 3600) continue;
          if (!canAttemptRecovery(`evo:${msgId}`)) continue;

          const pushName = String(m.pushName || '').trim();
          let resolvedJid = isPhoneJid(altJid) ? altJid : '';
          if (rawJid.endsWith('@lid') && !resolvedJid) {
            resolvedJid = await resolveLidToPhoneJid(instanceName, rawJid, pushName);
          }
          const targetJid = resolvedJid || rawJid;

          // Se já houve resposta nossa (fromMe) nesse chat após essa mensagem, ignora
          const lastFromMe = Math.max(
            latestFromMeByJid.get(rawJid) || 0,
            latestFromMeByJid.get(resolvedJid) || 0,
            latestFromMeByJid.get(altJid) || 0
          );
          if (lastFromMe >= ts) {
            markMessageSwept(msgId);
            continue;
          }

          // Verifica se a mensagem tem conteúdo real (texto, áudio, imagem ou contexto Meta Ad)
          const container = unwrapMessageContainer(m);
          const hasText = Boolean(extractIncomingText(container, m));
          const hasMedia = Boolean(container.audioMessage || container.pttMessage || container.imageMessage);
          if (!hasText && !hasMedia) {
            continue;
          }

          // Confere no banco se o José ou um humano já respondeu ou pausou a IA para esse lead
          const candidatePhones = [...new Set([rawJid, resolvedJid, altJid].filter(Boolean))];
          const cleanPhone10 = isPhoneJid(targetJid)
            ? targetJid.replace(/@.*$/, '').replace(/\D/g, '').slice(-10)
            : '';

          const alreadyHandled = await pool.query(
            `SELECT 1
             FROM leads l
             LEFT JOIN messages msg
               ON msg.lead_id = l.id
              AND msg.sender IN ('jose_ai', 'human')
              AND msg.created_at >= to_timestamp($3)
             WHERE l.reseller_id = $1
               AND (
                 l.phone = ANY($2::text[])
                 OR ($4 <> '' AND l.phone NOT LIKE '%@lid' AND RIGHT(REGEXP_REPLACE(COALESCE(l.phone, ''), '\\D', '', 'g'), 10) = $4)
               )
               AND (COALESCE(l.needs_human, false) = true OR msg.id IS NOT NULL)
             LIMIT 1`,
            [row.reseller_id, candidatePhones, ts - 15, cleanPhone10]
          );

          if (alreadyHandled.rows.length > 0) {
            markMessageSwept(msgId);
            continue;
          }

          markMessageSwept(msgId);
          registerRecoveryAttempt(`evo:${msgId}`);
          console.log(
            `🛟 [REPESCAGEM META/CTWA] Webhook perdido recuperado! Inst=${instanceName} | raw=${rawJid} | resolved=${resolvedJid || '-'} | msgId=${msgId} | idade=${ageSec}s`
          );

          const syntheticData = {
            ...m,
            key: {
              ...m.key,
              ...(resolvedJid && !m.key?.remoteJidAlt ? { remoteJidAlt: resolvedJid } : {}),
            },
          };

          await processIncomingEvolutionMessage(
            { event: 'messages.upsert', instance: instanceName, pushName, data: syntheticData },
            syntheticData,
            'messages.upsert',
            instanceName
          );

          await new Promise((r) => setTimeout(r, 1200));
        }
      } catch (instErr) {
        console.warn(`⚠️ [REPESCAGEM] Falha na instância ${instanceName}:`, instErr.message);
      }
    }
  } catch (err) {
    console.error('❌ [REPESCAGEM META/CTWA]:', err.message);
  } finally {
    missedSweepRunning = false;
  }
}

async function runAllRecoveries() {
  if (process.env.DISABLE_MISSED_SWEEP === 'true') return;
  await runMissedMessagesSweep();
  await recoverUnansweredLeadsFromDb();
}

setTimeout(runAllRecoveries, 30 * 1000); // logo após subir o servidor (pega o que ficou da noite)
setInterval(runAllRecoveries, 2 * 60 * 1000);

// Botão/rota manual: força agora a recuperação dos leads sem resposta do revendedor logado
app.post('/api/leads/recover-unanswered', auth, async (req, res) => {
  try {
    const summary = await recoverUnansweredLeadsFromDb(req.user.id);
    res.json({ success: true, ...summary });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao recuperar leads sem resposta.' });
  }
});

// ==========================================
// 14. BLINDAGEM CONTRA CRASH E INICIALIZAÇÃO DO SERVIDOR
// ==========================================
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ [UNHANDLED REJECTION]:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('⚠️ [UNCAUGHT EXCEPTION]:', err);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`API do José rodando na porta ${PORT}`));