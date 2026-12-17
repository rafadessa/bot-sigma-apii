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
const {
  DEFAULT_SIGMA_BASE_URL,
  SigmaApiError,
  createSigmaClient,
  extractHostFromUrl,
  pickTrialPackage,
  pickPaidPackage,
  verifySigmaWebhook,
} = require('./sigma');

const app = express();
app.use(cors());

// Webhook de entrada do Sigma (DEVE vir antes de express.json para validar HMAC no body bruto)
const processedSigmaEvents = new Set();
app.post('/api/webhooks/sigma', express.raw({ type: 'application/json', limit: '2mb' }), (req, res) => {
  const sigHeader = req.header('x-sigma-signature') || '';
  const secret = (process.env.SIGMA_WEBHOOK_SECRET || '').trim();
  if (!secret || !verifySigmaWebhook(req.body, sigHeader, secret)) {
    return res.status(401).json({ error: 'Assinatura X-Sigma-Signature inválida ou ausente.' });
  }

  let envelope = null;
  try {
    envelope = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'JSON inválido.' });
  }

  const eventId = String(envelope?.id || '');
  const eventName = String(envelope?.event || req.header('x-sigma-event') || '');
  if (eventId && processedSigmaEvents.has(eventId)) {
    return res.status(200).json({ received: true, duplicate: true });
  }
  if (eventId) {
    processedSigmaEvents.add(eventId);
    setTimeout(() => processedSigmaEvents.delete(eventId), 24 * 60 * 60 * 1000);
  }

  console.log(`📩 [SIGMA WEBHOOK] event=${eventName} | id=${eventId || '-'}`);
  res.status(200).json({ received: true });
});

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

// Pasta de áudios de remarketing e explicativos (.mp3 / .ogg / .webm / .m4a) hospedados no VPS
const AUDIOS_DIR = path.join(__dirname, 'audios');
if (!fs.existsSync(AUDIOS_DIR)) {
  fs.mkdirSync(AUDIOS_DIR, { recursive: true });
}
app.get('/audios', (req, res) => {
  res.json({
    ok: true,
    message: 'Use /audios/<nome-do-arquivo> para acessar um áudio específico.',
  });
});
app.use('/audios', express.static(AUDIOS_DIR));

app.get('/', (req, res) =>
  res.json({
    status: 'ok',
    app: 'API do Sérgio v1.3 (Painéis Isolados + Avisos Separados + Pausa Total)',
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

const JWT_SECRET = process.env.JWT_SECRET || 'sergio_sigma_super_secret_key';
const EVOLUTION_URL = (process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
const EVOLUTION_KEY = process.env.EVOLUTION_API_KEY;
const MP_ACCESS_TOKEN = process.env.MERCADO_PAGO_ACCESS_TOKEN;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

const BASE_URL = (process.env.BASE_URL || 'https://bot-sergio-sigma-api.easypanel.host').replace(/\/$/, '');
const DEFAULT_BOT_NAME = (process.env.DEFAULT_BOT_NAME || 'Sérgio').trim() || 'Sérgio';
const SIGMA_API_BASE_URL = (process.env.SIGMA_API_BASE_URL || DEFAULT_SIGMA_BASE_URL).replace(/\/$/, '');
const DEFAULT_HD_PLAYER_HOSTS = [
  'http://plus.lat',
  'http://bsinxx.cc',
  'http://cp04.org',
  'http://1l03.org',
  'http://kx85.org',
  'http://te10.org',
  'http://yt41.org',
];

function normalizeSigmaApiBaseUrl(raw) {
  const clean = String(raw || '').trim().replace(/\/+$/, '');
  if (!clean) return SIGMA_API_BASE_URL;
  const withProto = /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
  if (/\/api\/reseller-api\/v1$/i.test(withProto)) return withProto;
  return `${withProto}/api/reseller-api/v1`;
}

function normalizeSigmaOrigin(raw) {
  const clean = String(raw || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  const withProto = /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
  return withProto.replace(/\/api\/reseller-api\/v1$/i, '');
}

function getSigmaBaseUrlForReseller(reseller) {
  return normalizeSigmaApiBaseUrl(reseller?.sigma_base_url || '');
}

function isLifeSigmaReseller(reseller) {
  const url = String(reseller?.sigma_base_url || '').toLowerCase();
  const host = String(reseller?.hd_player_host || '').toLowerCase();
  const appsStr = JSON.stringify(reseller?.custom_apps || {}).toUpperCase();
  return url.includes('life.sigma.vin') || host.includes('bsinxx.cc') || appsStr.includes('BLACK PRO');
}

function getTrialHoursForReseller(reseller) {
  return isLifeSigmaReseller(reseller) ? 3 : 1;
}

function getTrialLabelForReseller(reseller) {
  const h = getTrialHoursForReseller(reseller);
  return h === 1 ? '1 hora' : `${h} horas`;
}

function getSigmaTokenForReseller(reseller) {
  return String(reseller?.natv_api_key || '').trim();
}

function getSigmaClientForReseller(reseller) {
  return createSigmaClient({
    token: getSigmaTokenForReseller(reseller),
    baseUrl: getSigmaBaseUrlForReseller(reseller),
  });
}

// Cache de servidores, pacotes e DNS do Sigma por revendedor (5 min, respeitando cota de 120 req/min)
const sigmaCatalogCache = new Map();

async function getSigmaContext(reseller, forceRefresh = false) {
  const token = getSigmaTokenForReseller(reseller);
  if (!token) throw new SigmaApiError('Token da API Sigma não configurado.', { status: 401 });

  const baseUrl = getSigmaBaseUrlForReseller(reseller);
  const cacheKey = `${reseller?.id || 'env'}:${baseUrl}:${token.slice(-8)}`;
  const cached = sigmaCatalogCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.ts < 5 * 60 * 1000) {
    return cached.data;
  }

  const sigma = getSigmaClientForReseller(reseller);
  const [servers, packages, ownDnsRes] = await Promise.all([
    sigma.listServers().catch(() => []),
    sigma.listPackages().catch(() => []),
    sigma.getOwnDns().catch(() => ({ data: [] })),
  ]);

  const dnsEntries = Array.isArray(ownDnsRes?.data) ? ownDnsRes.data : [];
  const dnsByServer = {};
  for (const row of dnsEntries) {
    const host = extractHostFromUrl(row?.dns || row?.inherited_dns || '');
    if (row?.server_id && host) dnsByServer[String(row.server_id)] = host;
  }

  const activeServers = servers.filter((s) => String(s.status || 'ACTIVE').toUpperCase() === 'ACTIVE');
  const defaultServerId =
    String(reseller?.sigma_server_id || process.env.SIGMA_DEFAULT_SERVER_ID || '').trim() ||
    activeServers[0]?.id ||
    servers[0]?.id ||
    packages.find((p) => String(p.is_trial || '').toUpperCase() === 'YES')?.server_id ||
    packages[0]?.server_id ||
    '';

  const trialPackage = pickTrialPackage(
    packages,
    defaultServerId,
    reseller?.sigma_trial_package_id || process.env.SIGMA_TRIAL_PACKAGE_ID || null
  );

  const defaultDns =
    dnsByServer[String(defaultServerId)] ||
    Object.values(dnsByServer)[0] ||
    extractHostFromUrl(reseller?.hd_player_host || process.env.XTREAM_HOST || '');

  const data = {
    servers,
    packages,
    dnsEntries,
    dnsByServer,
    defaultServerId: defaultServerId || trialPackage?.server_id || '',
    trialPackage,
    defaultDns,
  };
  sigmaCatalogCache.set(cacheKey, { ts: Date.now(), data });
  return data;
}

function getResellerPaidPackageMap(reseller) {
  const saved = reseller?.sigma_paid_packages && typeof reseller.sigma_paid_packages === 'object'
    ? reseller.sigma_paid_packages
    : {};
  return {
    1: saved[1] || saved['1'] || process.env.SIGMA_PACKAGE_1M || '',
    3: saved[3] || saved['3'] || process.env.SIGMA_PACKAGE_3M || '',
    6: saved[6] || saved['6'] || process.env.SIGMA_PACKAGE_6M || '',
    12: saved[12] || saved['12'] || process.env.SIGMA_PACKAGE_12M || '',
  };
}

function getResellerHdPlayerHost(reseller) {
  const custom = String(reseller?.hd_player_host || '').trim();
  if (custom) {
    return /^https?:\/\//i.test(custom) ? custom : `http://${custom}`;
  }
  return isLifeSigmaReseller(reseller) ? 'http://bsinxx.cc' : 'http://plus.lat';
}

const DEFAULT_APPS_SLIM = {
  samsung: [
    { name: 'ZUXO PLAYER', logo: `${BASE_URL}/logos/zuxo-player.png`, instructions: 'Preencha: Campo 1: slim | Campo 2: usuário | Campo 3: senha' },
    { name: 'CLOUDDY', logo: `${BASE_URL}/logos/clouddy.png`, instructions: 'Automático via configurar_clouddy' },
    { name: 'WATCH HUB', logo: `${BASE_URL}/logos/watch-hub.png`, instructions: 'Informe o código do provedor na loja da TV' },
  ],
  roku: [
    { name: 'ZUXO PLAYER', logo: `${BASE_URL}/logos/zuxo-player.png`, instructions: 'Preencha: Campo 1: slim | Campo 2: usuário | Campo 3: senha' },
    { name: 'WATCH HUB', logo: `${BASE_URL}/logos/watch-hub.png`, instructions: 'Informe o código do provedor na loja Roku' },
  ],
  lg: [
    { name: 'ZUXO PLAYER', logo: `${BASE_URL}/logos/zuxo-player.png`, instructions: 'Preencha: Campo 1: slim | Campo 2: usuário | Campo 3: senha' },
    { name: 'CLOUDDY', logo: `${BASE_URL}/logos/clouddy.png`, instructions: 'Automático via configurar_clouddy' },
    { name: 'WATCH HUB', logo: `${BASE_URL}/logos/watch-hub.png`, instructions: 'Informe o código do provedor na LG Content Store' },
  ],
  android: [
    { name: 'SLIM SMART', logo: `${BASE_URL}/logos/slim-smart.png`, instructions: 'Via app Downloader usando o código 8659974 (PREFERÊNCIA)' },
    { name: 'SLIM IBO', logo: `${BASE_URL}/logos/slim-ibo.png`, instructions: 'Via app Downloader usando o código 3718531' },
    { name: 'SLIM XC LIGHT', logo: `${BASE_URL}/logos/slim-xc-light.png`, instructions: 'Via app Downloader usando o código 5897858' },
  ],
};

const DEFAULT_APPS_LIFE = {
  samsung: [
    { name: 'MEDIA STATION X', logo: `${BASE_URL}/logos/media-station-x.png`, instructions: 'Acessar o Sintonia pelo Media Station X' },
    { name: 'CLOUDDY', logo: `${BASE_URL}/logos/clouddy.png`, instructions: 'Automático via configurar_clouddy' },
  ],
  roku: [
    { name: 'CLOUDDY', logo: `${BASE_URL}/logos/clouddy.png`, instructions: 'Automático via configurar_clouddy' },
  ],
  lg: [
    { name: 'MEDIA STATION X', logo: `${BASE_URL}/logos/media-station-x.png`, instructions: 'Acessar o Sintonia pelo Media Station X' },
    { name: 'CLOUDDY', logo: `${BASE_URL}/logos/clouddy.png`, instructions: 'Automático via configurar_clouddy' },
  ],
  android: [
    { name: 'BLACK PRO', logo: `${BASE_URL}/logos/black-pro.png`, instructions: 'Via app Downloader usando o código 1030537' },
  ],
};

function getResellerApps(reseller, filterMaxPlayer = false) {
  const cfg = reseller?.custom_apps;
  const defaults = isLifeSigmaReseller(reseller) ? DEFAULT_APPS_LIFE : DEFAULT_APPS_SLIM;
  const pickList = (key, fallback = []) =>
    cfg && typeof cfg === 'object' && Array.isArray(cfg[key]) && cfg[key].length
      ? cfg[key]
      : fallback;

  const raw = {
    samsung: pickList('samsung', defaults.samsung),
    roku: pickList('roku', defaults.roku),
    lg: pickList('lg', defaults.lg),
    android: pickList('android', defaults.android),
    vidaa: pickList('vidaa', []),
    old_tvs: pickList('old_tvs', []),
    firestick: pickList('firestick', defaults.android),
    ios: pickList('ios', []),
    pc_xbox: pickList('pc_xbox', []),
  };

  if (!filterMaxPlayer || reseller?.maxplayer_token) return raw;

  const withoutMax = (list) =>
    list.filter((a) => !String(a.name || '').toUpperCase().includes('MAXPLAYER'));

  return {
    samsung: withoutMax(raw.samsung),
    roku: withoutMax(raw.roku),
    lg: withoutMax(raw.lg),
    android: withoutMax(raw.android),
    vidaa: withoutMax(raw.vidaa),
    old_tvs: withoutMax(raw.old_tvs),
    firestick: withoutMax(raw.firestick),
    ios: withoutMax(raw.ios),
    pc_xbox: withoutMax(raw.pc_xbox),
  };
}

const VIP_NATV_KEYS = (process.env.VIP_SIGMA_KEYS || process.env.VIP_NATV_KEYS || '')
  .split(',')
  .map((k) => k.trim())
  .filter(Boolean);

function isVipReseller(reseller) {
  const sigmaTk = String(reseller?.natv_api_key || '').trim();
  const gestorTk = String(reseller?.gestor_token || '').trim();
  return Boolean(
    (sigmaTk && VIP_NATV_KEYS.includes(sigmaTk)) ||
    (gestorTk && VIP_NATV_KEYS.includes(gestorTk))
  );
}

// ==========================================
// SISTEMA DE CARTEIRA / TRIAL (24H GRÁTIS DESATIVADO)
// ==========================================
function getTrialStatus() {
  return {
    active: false,
    used: true,
    remainingSeconds: 0,
    startedAt: null,
    expiresAt: null,
  };
}

function isTrialActive() {
  return false;
}

function canUseBot(reseller) {
  return isVipReseller(reseller) || Number(reseller?.wallet_balance || 0) > 0;
}

function shouldDebitBot(reseller) {
  return !isVipReseller(reseller);
}

async function activateTrialOnFirstConnect() {
  return null;
}

// Tabela padrão de preços (pode ser sobrescrita por revendedor em custom_prices)
const DEFAULT_PLAN_PRICES = {
  1: { 1: 20.0, 3: 60.0, 6: 120.0, 12: 200.0 },
  2: { 1: 35.0, 3: 110.0, 6: 180.0 },
  3: { 1: 50.0, 3: 150.0, 6: 300.0 },
  4: { 1: 60.0 },
};

function getResellerPrices(reseller) {
  const custom = reseller?.custom_prices;
  if (!custom || typeof custom !== 'object') return DEFAULT_PLAN_PRICES;
  const optPrice = (v) => {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const p2_12 = optPrice(custom?.[2]?.[12]);
  return {
    1: {
      1: optPrice(custom?.[1]?.[1]) ?? DEFAULT_PLAN_PRICES[1][1],
      3: optPrice(custom?.[1]?.[3]) ?? DEFAULT_PLAN_PRICES[1][3],
      6: optPrice(custom?.[1]?.[6]) ?? DEFAULT_PLAN_PRICES[1][6],
      12: optPrice(custom?.[1]?.[12]) ?? DEFAULT_PLAN_PRICES[1][12],
    },
    2: {
      1: optPrice(custom?.[2]?.[1]) ?? DEFAULT_PLAN_PRICES[2][1],
      3: optPrice(custom?.[2]?.[3]) ?? DEFAULT_PLAN_PRICES[2][3],
      6: optPrice(custom?.[2]?.[6]) ?? DEFAULT_PLAN_PRICES[2][6],
      ...(p2_12 ? { 12: p2_12 } : {}),
    },
    3: {
      1: optPrice(custom?.[3]?.[1]) ?? DEFAULT_PLAN_PRICES[3][1],
      3: optPrice(custom?.[3]?.[3]) ?? DEFAULT_PLAN_PRICES[3][3],
      6: optPrice(custom?.[3]?.[6]) ?? DEFAULT_PLAN_PRICES[3][6],
    },
    4: {
      1: optPrice(custom?.[4]?.[1]) ?? DEFAULT_PLAN_PRICES[4][1],
    },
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
    3: {
      1: parseOpt(promo?.[3]?.[1]),
      3: parseOpt(promo?.[3]?.[3]),
      6: parseOpt(promo?.[3]?.[6]),
    },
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
        sigma_base_url: user.sigma_base_url || '',
        id: user.id,
        name: user.name,
        email: user.email,
        wallet_balance: user.wallet_balance,
        natv_credits: user.natv_credits,
        has_natv_key: Boolean(user.natv_api_key),
        has_sigma_token: Boolean(user.natv_api_key),
        has_notifique_token: isNotifiqueReseller(user),
        gestor_provider: user.gestor_provider || 'native',
        watch_hub_code: user.watch_hub_code || '',
        has_maxplayer_token: Boolean(user.maxplayer_token),
        has_mp_token: Boolean(user.mp_access_token),
        support_whatsapp: user.support_whatsapp || '',
        alerts_whatsapp: user.alerts_whatsapp || '',
        bot_name: user.bot_name || DEFAULT_BOT_NAME,
        is_vip: isVipReseller(user),
        trial: getTrialStatus(user),
      },
    });
  } catch {
    res.status(500).json({ error: 'Erro ao fazer login' });
  }
});

async function handleSigmaTokenLogin(req, res) {
  const rawKey = String(
    req.body?.sigma_token || req.body?.sigma_api_token || req.body?.natv_api_key || ''
  ).trim();
  const originUrl = normalizeSigmaOrigin(req.body?.sigma_base_url || '');
  const apiBaseUrl = normalizeSigmaApiBaseUrl(originUrl);

  if (!rawKey) {
    return res.status(400).json({ error: 'Informe seu Token da API de Revenda do Sigma' });
  }

  try {
    const sigma = createSigmaClient({ token: rawKey, baseUrl: apiBaseUrl });
    const meRes = await sigma.getMe();
    const me = meRes.data || {};
    const credits = Number(me.creditsBalance ?? 0);
    const resellerName = me.username || `revenda_${me.id || Date.now()}`;
    const fakeEmail = `${resellerName.toLowerCase().replace(/[^a-z0-9]/g, '')}@sigma.sergio`;

    let result = await pool.query('SELECT * FROM resellers WHERE natv_api_key = $1', [rawKey]);
    let user = result.rows[0];

    if (!user) {
      const dummyHash = await bcrypt.hash(rawKey, 10);
      const insert = await pool.query(
        `INSERT INTO resellers (name, email, password_hash, natv_api_key, natv_credits, sigma_base_url, bot_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (email) DO UPDATE SET natv_api_key = $4, natv_credits = $5, sigma_base_url = COALESCE(NULLIF($6, ''), resellers.sigma_base_url)
         RETURNING *`,
        [resellerName, fakeEmail, dummyHash, rawKey, credits, originUrl || null, DEFAULT_BOT_NAME]
      );
      user = insert.rows[0];
    } else {
      const update = await pool.query(
        `UPDATE resellers
         SET natv_credits = $1,
             name = $2,
             sigma_base_url = COALESCE(NULLIF($3, ''), sigma_base_url)
         WHERE id = $4 RETURNING *`,
        [credits, resellerName, originUrl || null, user.id]
      );
      user = update.rows[0];
    }

    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

    res.json({
      token,
      user: {
        sigma_base_url: user.sigma_base_url || '',
        id: user.id,
        name: user.name,
        email: user.email,
        wallet_balance: user.wallet_balance,
        natv_credits: user.natv_credits,
        sigma_credits: user.natv_credits,
        has_natv_key: true,
        has_sigma_token: true,
        has_notifique_token: isNotifiqueReseller(user),
        gestor_provider: user.gestor_provider || 'native',
        watch_hub_code: user.watch_hub_code || '',
        has_maxplayer_token: Boolean(user.maxplayer_token),
        has_mp_token: Boolean(user.mp_access_token),
        support_whatsapp: user.support_whatsapp || '',
        alerts_whatsapp: user.alerts_whatsapp || '',
        bot_name: user.bot_name || DEFAULT_BOT_NAME,
        is_vip: isVipReseller(user),
        trial: getTrialStatus(user),
      },
    });
  } catch (err) {
    if (err instanceof SigmaApiError) {
      const status = [401, 402, 403, 429].includes(err.status) ? err.status : 401;
      return res.status(status).json({ error: err.message, code: err.code || undefined });
    }
    console.error('Erro detalhado no sigma-login:', err);
    res.status(500).json({ error: `Erro interno: ${err.message}` });
  }
}

app.post('/api/auth/natv-login', handleSigmaTokenLogin);
app.post('/api/auth/sigma-login', handleSigmaTokenLogin);

// Login 1-clique com Chave de API do Gestor Notifique
app.post('/api/auth/notifique-login', async (req, res) => {
  const rawToken = String(
    req.body?.notifique_token ||
      req.body?.gestor_token ||
      req.body?.api_key ||
      req.body?.token ||
      ''
  )
    .trim()
    .replace(/^Bearer\s+/i, '')
    .trim();

  if (!rawToken) {
    return res.status(400).json({ error: 'Informe sua Chave de API do Notifique.' });
  }

  try {
    const checkRes = await fetch(`${NOTIFIQUE_API_BASE}/servidores`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${rawToken}` },
    });

    if (!checkRes.ok) {
      return res.status(401).json({
        error: 'Chave da API Notifique inválida ou revogada. Confira sua chave no painel Notifique.',
      });
    }

    const data = await checkRes.json().catch(() => ({}));
    const servidores = Array.isArray(data?.servidores) ? data.servidores : [];
    const requestedServerId = String(req.body?.server_id || '').replace(/\D/g, '');
    const serverId = requestedServerId || (servidores[0]?.id ? String(servidores[0].id) : '');

    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex').slice(0, 12);
    const customName = String(req.body?.name || '').trim();
    const defaultName =
      customName ||
      String(servidores[0]?.nome || servidores[0]?.name || '').trim() ||
      `Revenda Notifique ${tokenHash.slice(0, 6)}`;
    const fakeEmail = `notifique_${tokenHash}@notifique.sergio`;

    let result = await pool.query(
      `SELECT * FROM resellers WHERE gestor_provider = 'notifique' AND gestor_token = $1 LIMIT 1`,
      [rawToken]
    );
    let user = result.rows[0];

    if (!user) {
      const dummyHash = await bcrypt.hash(rawToken, 10);
      const insert = await pool.query(
        `INSERT INTO resellers
           (name, email, password_hash, gestor_provider, gestor_token, gestor_webhook_url, bot_name)
         VALUES ($1, $2, $3, 'notifique', $4, $5, $6)
         ON CONFLICT (email) DO UPDATE SET
           gestor_provider = 'notifique',
           gestor_token = $4,
           gestor_webhook_url = COALESCE(NULLIF($5, ''), resellers.gestor_webhook_url)
         RETURNING *`,
        [defaultName, fakeEmail, dummyHash, rawToken, serverId || null, DEFAULT_BOT_NAME]
      );
      user = insert.rows[0];
    } else {
      const update = await pool.query(
        `UPDATE resellers
         SET gestor_webhook_url = COALESCE(NULLIF($1, ''), gestor_webhook_url),
             name = COALESCE(NULLIF($2, ''), name)
         WHERE id = $3
         RETURNING *`,
        [serverId || null, customName || null, user.id]
      );
      user = update.rows[0];
    }

    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

    res.json({
      token,
      servidores,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        wallet_balance: user.wallet_balance,
        natv_credits: user.natv_credits || 0,
        sigma_credits: user.natv_credits || 0,
        has_natv_key: Boolean(user.natv_api_key),
        has_sigma_token: Boolean(user.natv_api_key),
        has_notifique_token: true,
        gestor_provider: 'notifique',
        auth_provider: 'notifique',
        notifique_server_id: user.gestor_webhook_url || serverId || '',
        watch_hub_code: user.watch_hub_code || '',
        has_maxplayer_token: Boolean(user.maxplayer_token),
        has_mp_token: Boolean(user.mp_access_token),
        support_whatsapp: user.support_whatsapp || '',
        alerts_whatsapp: user.alerts_whatsapp || '',
        bot_name: user.bot_name || DEFAULT_BOT_NAME,
        is_vip: isVipReseller(user),
        trial: getTrialStatus(user),
      },
    });
  } catch (err) {
    console.error('❌ [NOTIFIQUE LOGIN]:', err.message);
    res.status(500).json({ error: 'Erro interno ao conectar na API Notifique.' });
  }
});

// ==========================================
// 2. INTEGRAÇÕES E PERSONALIZAÇÕES DO REVENDEDOR (SIGMA API v1)
// ==========================================
async function handleSigmaValidate(req, res) {
  const rawKey = String(
    req.body?.sigma_token || req.body?.sigma_api_token || req.body?.natv_api_key || ''
  ).trim();
  if (!rawKey) return res.status(400).json({ error: 'Informe o Token da API Sigma' });

  const hasUrlField = req.body?.sigma_base_url !== undefined;
  const originUrl = hasUrlField ? normalizeSigmaOrigin(req.body.sigma_base_url) : undefined;
  const apiBaseUrl = normalizeSigmaApiBaseUrl(originUrl || '');

  try {
    const sigma = createSigmaClient({ token: rawKey, baseUrl: apiBaseUrl });
    const meRes = await sigma.getMe();
    const me = meRes.data || {};
    const credits = Number(me.creditsBalance ?? 0);

    if (hasUrlField) {
      await pool.query(
        'UPDATE resellers SET natv_api_key = $1, natv_credits = $2, sigma_base_url = $3 WHERE id = $4',
        [rawKey, credits, originUrl || null, req.user.id]
      );
    } else {
      await pool.query(
        'UPDATE resellers SET natv_api_key = $1, natv_credits = $2 WHERE id = $3',
        [rawKey, credits, req.user.id]
      );
    }
    sigmaCatalogCache.clear();
    res.json({
      success: true,
      credits,
      sigma_credits: credits,
      sigma_base_url: originUrl || '',
      sigmaData: me,
      natvData: me,
    });
  } catch (err) {
    if (err instanceof SigmaApiError) {
      return res.status(err.status === 429 ? 429 : 400).json({ error: err.message, code: err.code || undefined });
    }
    res.status(500).json({ error: 'Erro ao conectar na API Sigma' });
  }
}

app.post('/api/natv/validate', auth, handleSigmaValidate);
app.post('/api/sigma/validate', auth, handleSigmaValidate);
app.post('/api/integrations/sigma', auth, handleSigmaValidate);

app.get('/api/sigma/catalog', auth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT id, natv_api_key, sigma_base_url, sigma_server_id, sigma_trial_package_id, sigma_paid_packages, hd_player_host FROM resellers WHERE id = $1',
      [req.user.id]
    );
    const reseller = r.rows[0];
    if (!reseller) return res.status(404).json({ error: 'Revendedor não encontrado' });

    const ctx = await getSigmaContext(reseller, req.query.force === '1');
    res.json({
      success: true,
      selected_server_id: ctx.defaultServerId,
      selected_trial_package_id: ctx.trialPackage?.id || null,
      paid_packages_map: getResellerPaidPackageMap(reseller),
      default_dns: ctx.defaultDns,
      servers: ctx.servers,
      packages: ctx.packages,
      dns: ctx.dnsEntries,
    });
  } catch (err) {
    const status = err instanceof SigmaApiError && [401, 402, 403, 429].includes(err.status) ? err.status : 500;
    res.status(status).json({ error: err.message || 'Erro ao carregar catálogo do Sigma' });
  }
});

app.post('/api/sigma/config', auth, async (req, res) => {
  const { sigma_server_id, sigma_trial_package_id, sigma_paid_packages } = req.body || {};
  try {
    await pool.query(
      `UPDATE resellers
       SET sigma_server_id = COALESCE($1, sigma_server_id),
           sigma_trial_package_id = COALESCE($2, sigma_trial_package_id),
           sigma_paid_packages = COALESCE($3, sigma_paid_packages)
       WHERE id = $4`,
      [
        sigma_server_id !== undefined ? String(sigma_server_id || '').trim() || null : null,
        sigma_trial_package_id !== undefined ? String(sigma_trial_package_id || '').trim() || null : null,
        sigma_paid_packages && typeof sigma_paid_packages === 'object' ? JSON.stringify(sigma_paid_packages) : null,
        req.user.id,
      ]
    );
    sigmaCatalogCache.clear();
    res.json({ success: true });
  } catch (err) {
    console.error('❌ [POST /api/sigma/config]:', err.message);
    res.status(500).json({ error: 'Erro ao salvar configuração do Sigma' });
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
      'SELECT id, natv_api_key, sigma_base_url, natv_credits, gestor_provider, gestor_token, wallet_balance, trial_started_at, trial_expires_at, trial_used FROM resellers WHERE id = $1',
      [userId]
    );
    const reseller = r.rows[0];
    if (!reseller) return res.status(404).json({ error: 'Revendedor não encontrado' });

    const trial = getTrialStatus(reseller);
    const cached = natvCreditsCache.get(userId);
    const cacheTtl = cached?.rateLimited ? (cached.retryAfterMs || 60000) : 180000;
    if ((!forceSync || cached?.rateLimited) && cached && Date.now() - cached.ts < cacheTtl) {
      return res.json({
        natv_credits: cached.credits,
        sigma_credits: cached.credits,
        credits: cached.credits,
               wallet_balance: isVipReseller(reseller)
          ? Math.max(Number(reseller.wallet_balance || 0), 500)
          : reseller.wallet_balance, trial,
      });
    }

    let credits = parseNatvCredits(reseller.natv_credits, 0);
    if (getSigmaTokenForReseller(reseller)) {
      try {
        const sigma = getSigmaClientForReseller(reseller);
        const meRes = await sigma.getMe();
        const rawCredits = meRes.data?.creditsBalance;
        credits = parseNatvCredits(rawCredits, credits);
        await pool.query('UPDATE resellers SET natv_credits = $1 WHERE id = $2', [credits, userId]);
        checkAndAlertLowCredits(userId, credits).catch(() => {});
        natvCreditsCache.set(userId, { ts: Date.now(), credits, rateLimited: false });
      } catch (sigmaErr) {
        if (sigmaErr instanceof SigmaApiError && sigmaErr.status === 429) {
          const retryMs = Math.max(30, Number(sigmaErr.headers?.retryAfter || 60)) * 1000;
          natvCreditsCache.set(userId, { ts: Date.now(), credits, rateLimited: true, retryAfterMs: retryMs });
          console.warn(`⚠️ [SYNC-CREDITS] Sigma retornou 429 (cooldown ${Math.round(retryMs / 1000)}s ativado, usando saldo salvo: ${credits}).`);
        } else {
          console.error(`❌ [SYNC-CREDITS] Sigma erro (${sigmaErr.status || 'ERR'}): ${sigmaErr.message}`);
        }
      }
    }

    res.json({
      natv_credits: credits,
      sigma_credits: credits,
      credits,
              wallet_balance: isVipReseller(reseller)
          ? Math.max(Number(reseller.wallet_balance || 0), 500)
          : reseller.wallet_balance,trial,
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
            notes: `Renovado via Sérgio (${months}m / ${screens} tela(s))`,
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
          notes: `Ativado via Sérgio (${months}m / ${screens} tela(s))`,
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
          nota: `Ativado via Sérgio (${months}m / ${screens} tela(s))`,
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
    const r = await pool.query('SELECT id, hd_player_host, sigma_base_url, custom_apps FROM resellers WHERE id = $1', [req.user.id]);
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

function getResellerAlertsPhone(reseller) {
  const raw = String(reseller?.alerts_whatsapp || reseller?.support_whatsapp || '').replace(/\D/g, '');
  if (raw.length < 10) return '';
  return raw.length <= 11 ? `55${raw}` : raw;
}

app.get('/api/reseller/alerts-whatsapp', auth, async (req, res) => {
  try {
    const r = await pool.query('SELECT alerts_whatsapp FROM resellers WHERE id = $1', [req.user.id]);
    res.json({ alerts_whatsapp: r.rows[0]?.alerts_whatsapp || '' });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar WhatsApp de avisos importantes' });
  }
});

app.post('/api/reseller/alerts-whatsapp', auth, async (req, res) => {
  const cleanPhone = String(req.body?.alerts_whatsapp || '').replace(/\D/g, '');
  try {
    await pool.query('UPDATE resellers SET alerts_whatsapp = $1 WHERE id = $2', [cleanPhone, req.user.id]);
    res.json({ success: true, alerts_whatsapp: cleanPhone });
  } catch {
    res.status(500).json({ error: 'Erro ao salvar WhatsApp de avisos importantes' });
  }
});

app.get('/api/reseller/apps', auth, async (req, res) => {
  try {
    const r = await pool.query('SELECT custom_apps, maxplayer_token, sigma_base_url, hd_player_host FROM resellers WHERE id = $1', [req.user.id]);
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
      bot_name: row.bot_name || DEFAULT_BOT_NAME,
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
  const botName = String(req.body?.bot_name || DEFAULT_BOT_NAME).trim() || DEFAULT_BOT_NAME;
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
      return res.status(400).json({ error: 'Saldo insuficiente na Carteira Sérgio para iniciar disparos.' });
    }

    const instanceName = instRes.rows[0]?.instance_name || `sigma_${String(resellerId).slice(0, 8)}`;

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
         AND COALESCE(instance_name, '') NOT LIKE 'sigma_sup_%'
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
      ? `sigma_sup_${req.user.id.slice(0, 8)}`
      : `sigma_${req.user.id.slice(0, 8)}`;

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
  const salesInstance = `sigma_${req.user.id.slice(0, 8)}`;
  const supportInstance = `sigma_sup_${req.user.id.slice(0, 8)}`;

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
// 4. RECARGA DA CARTEIRA (BLINDADA CONTRA DUPLICIDADE DE SALDO)
// ==========================================
const inFlightWalletPayments = new Set();

app.post('/api/wallet/recharge', auth, async (req, res) => {
  const { amount } = req.body;
  if (!amount || amount < 5) return res.status(400).json({ error: 'Valor mínimo de recarga é R$ 5,00' });
  if (!MP_ACCESS_TOKEN) return res.status(500).json({ error: 'MERCADO_PAGO_ACCESS_TOKEN não configurado.' });

  try {
    const rawEmail = String(req.user.email || '').trim().toLowerCase();
    const normalizedEmail = rawEmail.replace(/\.(jose|sergio)$/i, '.com');
    const payerEmail = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(normalizedEmail)
      ? normalizedEmail
      : 'recarga@sergiobot.com';

    const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `${req.user.id}-${Date.now()}`,
      },
      body: JSON.stringify({
        transaction_amount: Number(amount),
        description: `Recarga Carteira Sérgio - ${payerEmail}`,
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
        'SELECT wallet_balance, natv_api_key, gestor_token, trial_started_at, trial_expires_at, trial_used FROM resellers WHERE id = $1',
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
async function deleteNotifiqueClient(reseller, lead) {
  if (!isNotifiqueReseller(reseller)) return { ok: false, skipped: true };

  const token = reseller.gestor_token.trim();
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  const idsToDelete = new Set();
  if (lead?.notifique_client_id) {
    const numId = Number(lead.notifique_client_id);
    if (numId > 0) idsToDelete.add(numId);
  }

  if (lead?.natv_username) {
    const byUser = await findNotifiqueClientByUsername(token, lead.natv_username).catch(() => null);
    if (byUser?.id > 0) idsToDelete.add(Number(byUser.id));
  }

  const whats = getCleanBrazilWhats(lead?.phone);
  if (whats) {
    const byWhats = await findNotifiqueClientByWhats(token, whats).catch(() => null);
    if (byWhats?.id > 0) idsToDelete.add(Number(byWhats.id));
  }

  if (idsToDelete.size === 0) {
    console.log(`ℹ️ [NOTIFIQUE DELETE] Nenhum cadastro antigo encontrado para remover (${whats || lead?.natv_username || '-'}).`);
    return { ok: true, deletedCount: 0 };
  }

  let deletedCount = 0;
  for (const clientId of idsToDelete) {
    try {
      const delRes = await fetch(`${NOTIFIQUE_API_BASE}/clientes/${encodeURIComponent(clientId)}`, {
        method: 'DELETE',
        headers,
      });
      const delBody = await delRes.text().catch(() => '');
      console.log(`🗑️ [NOTIFIQUE DELETE] Cliente #${clientId} | Status ${delRes.status} | Resp: ${delBody.slice(0, 200)}`);
      if (delRes.ok || delRes.status === 404) {
        deletedCount++;
      }
    } catch (err) {
      console.error(`❌ [NOTIFIQUE DELETE] Erro ao deletar cliente #${clientId}:`, err.message);
    }
  }

  return { ok: deletedCount > 0, deletedCount };
}

async function hasClientAlreadyTested(activeReseller, lead) {
  if (!lead) return false;

  // 1. Verifica no próprio lead atual
  if (lead.test_created_at || lead.natv_username) {
    return true;
  }

  // 2. Verifica se o mesmo número já testou em outro atendimento da revenda
  const cleanDigits = String(lead.phone || '').endsWith('@lid')
    ? ''
    : String(lead.phone || '').replace(/@.*$/, '').replace(/\D/g, '').slice(-10);

  if (cleanDigits.length >= 8) {
    const prevLeadRes = await pool.query(
      `SELECT id, natv_username, notifique_client_id
       FROM leads
       WHERE reseller_id = $1
         AND id <> $2
         AND (test_created_at IS NOT NULL OR COALESCE(TRIM(natv_username), '') <> '')
         AND phone NOT LIKE '%@lid'
         AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3
       LIMIT 1`,
      [activeReseller.id, lead.id, cleanDigits]
    );
    if (prevLeadRes.rows[0]) {
      if (prevLeadRes.rows[0].notifique_client_id && !lead.notifique_client_id) {
        lead.notifique_client_id = prevLeadRes.rows[0].notifique_client_id;
      }
      if (prevLeadRes.rows[0].natv_username && !lead.natv_username) {
        lead.natv_username = prevLeadRes.rows[0].natv_username;
      }
      return true;
    }
  }

  // 3. Se usa Notifique, consulta direto na API pelo WhatsApp
  if (isNotifiqueReseller(activeReseller)) {
    const whats = getCleanBrazilWhats(lead.phone);
    if (whats) {
      const found = await findNotifiqueClientByWhats(activeReseller.gestor_token.trim(), whats).catch(() => null);
      if (found?.id) {
        lead.notifique_client_id = String(found.id);
        await pool.query(
          'UPDATE leads SET notifique_client_id = $1 WHERE id = $2',
          [String(found.id), lead.id]
        ).catch(() => {});
        return true;
      }
    }
  }

  return false;
}
// ==========================================
// 4.5 INTEGRAÇÃO NATIVA NOTIFIQUE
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

function parseNotifiqueDateMs(rawDate) {
  const s = String(rawDate || '').trim();
  if (!s) return NaN;
  const br = s.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:[\sT]+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (br) {
    const [, dd, mm, yyyy, hh = '23', mi = '59', ss = '59'] = br;
    return Date.parse(`${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}-03:00`);
  }
  return Date.parse(s.includes('T') ? s : s.replace(' ', 'T'));
}

async function listNotifiqueClients(token) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return [];
  const res = await fetch(`${NOTIFIQUE_API_BASE}/clientes`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${cleanToken}` },
  });
  if (!res.ok) {
    throw new Error(`Notifique retornou HTTP ${res.status} ao listar clientes.`);
  }
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data)
    ? data
    : Array.isArray(data?.clientes)
      ? data.clientes
      : Array.isArray(data?.data)
        ? data.data
        : [];
}

async function createTestViaNotifique(reseller, lead) {
  if (!isNotifiqueReseller(reseller)) return { ok: false, skipped: true };

  const whats = getCleanBrazilWhats(lead?.phone);
  if (!whats) return { ok: false, error: 'Número do lead incompatível com formato DDI+DDD+número.' };

  const serverId = await resolveNotifiqueServerId(reseller);
  if (!serverId) return { ok: false, error: 'ID do servidor Notifique não encontrado.' };

  const token = reseller.gestor_token.trim();

  const extractCreds = (source, fallbackData = {}) => {
    const obj = typeof source === 'object' && source !== null ? source : {};
    return {
      clientId: Number(obj.id || obj.id_banco || obj.idBanco || fallbackData.id || fallbackData.id_banco || fallbackData.idBanco || 0),
      username: String(obj.login || obj.usuario || obj.username || fallbackData.login || fallbackData.usuario || fallbackData.username || '').trim(),
      password: String(obj.senha || obj.password || fallbackData.senha || fallbackData.password || '').trim(),
      domain: String(obj.dominio || obj.dns || obj.host || obj.url || fallbackData.dominio || fallbackData.dns || '').trim(),
    };
  };

  let clientId = 0;
  let username = '';
  let password = '';
  let domain = '';
  let lastError = 'Falha ao gerar teste no Notifique.';

  for (let attempt = 1; attempt <= 2; attempt++) {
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
      console.log(`🧪 [NOTIFIQUE TESTE TENTATIVA ${attempt}] Status ${res.status} | Resp:`, JSON.stringify(data).slice(0, 350));

      if (res.ok) {
        const obj = typeof data?.cliente === 'object' && data.cliente !== null ? data.cliente : data;
        ({ clientId, username, password, domain } = extractCreds(obj, data));

        if (!username || !password) {
          await new Promise((r) => setTimeout(r, 1500));
          const found = await findNotifiqueClientByWhats(token, whats);
          if (found?.raw) {
            const c = extractCreds(found.raw);
            clientId = clientId || found.id || c.clientId;
            username = username || c.username;
            password = password || c.password;
            domain = domain || c.domain;
          }
        }
        break;
      }

      lastError = data?.message || data?.erro || `Status ${res.status}`;

      if (res.status === 502 || res.status === 504) {
        console.warn(`⚠️ [NOTIFIQUE TESTE] Timeout (${res.status}). Verificando se o teste foi criado para ${whats}...`);
        await new Promise((r) => setTimeout(r, 3000));
        const found = await findNotifiqueClientByWhats(token, whats);
        if (found?.raw) {
          const c = extractCreds(found.raw);
          if (c.username) {
            console.log(`✅ [NOTIFIQUE TESTE RECUPERADO] Teste já havia sido criado (${c.username}) mesmo após ${res.status}!`);
            clientId = found.id || c.clientId;
            username = c.username;
            password = c.password;
            domain = c.domain;
            break;
          }
        }
        if (attempt < 2) {
          console.log(`🔄 [NOTIFIQUE TESTE] Não encontrado após ${res.status}. Fazendo tentativa 2...`);
          continue;
        }
      }

      return { ok: false, error: lastError };
    } catch (err) {
      lastError = err.message;
      console.error(`❌ [NOTIFIQUE TESTE TENTATIVA ${attempt}] Exceção:`, err.message);
      await new Promise((r) => setTimeout(r, 3000));
      const found = await findNotifiqueClientByWhats(token, whats).catch(() => null);
      if (found?.raw) {
        const c = extractCreds(found.raw);
        if (c.username) {
          clientId = found.id || c.clientId;
          username = c.username;
          password = c.password;
          domain = c.domain;
          break;
        }
      }
      if (attempt < 2) continue;
      return { ok: false, error: lastError };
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
    return { ok: false, error: lastError || 'Notifique não retornou o login criado.' };
  }

  return { ok: true, clientId, username, password, domain };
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

    if (targetUsername) {
      found = await findNotifiqueClientByUsername(token, targetUsername);
    }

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
// 5. WEBHOOK DE VENDA DE PLANOS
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
  return instRes.rows[0]?.instance_name || `sigma_${String(resellerId).slice(0, 8)}`;
}

async function activateSigmaPlanWithScreens(reseller, lead, months, screens) {
  const cleanMonths = Number(months) || 1;
  const cleanScreens = Math.max(1, Number(screens) || 1);
  const sigma = getSigmaClientForReseller(reseller);

  let activated = false;
  let actData = {};
  let multiScreenConfirmed = cleanScreens <= 1;

  try {
    let customer = null;
    if (lead?.sigma_customer_id) {
      try {
        const res = await sigma.getCustomer(lead.sigma_customer_id);
        customer = res.data || null;
      } catch {}
    }
    if (!customer && lead?.natv_username) {
      customer = await sigma.findCustomerByUsername(lead.natv_username);
    }
    if (!customer?.id) {
      console.error(`❌ [SIGMA ATIVAÇÃO] Cliente ${lead?.natv_username || '-'} não encontrado no painel Sigma.`);
      return { activated: false, actData: {}, multiScreenConfirmed: false };
    }

    const ctx = await getSigmaContext(reseller);
    const serverId = customer.server_id || lead.sigma_server_id || ctx.defaultServerId;
    const paidPkg = pickPaidPackage(ctx.packages, serverId, cleanMonths, getResellerPaidPackageMap(reseller));
    if (!paidPkg?.id) {
      console.error(`❌ [SIGMA ATIVAÇÃO] Nenhum pacote pago encontrado para ${cleanMonths}m no servidor ${serverId}.`);
      return { activated: false, actData: {}, multiScreenConfirmed: false };
    }

    const renewRes = await sigma.renewCustomer(customer.id, {
      package_id: paidPkg.id,
      connections: cleanScreens,
    });
    const renewed = renewRes.data || {};
    actData = renewed;
    activated = true;

    await pool.query(
      `UPDATE leads
       SET sigma_customer_id = $1,
           sigma_server_id = COALESCE($2, sigma_server_id),
           sigma_package_id = COALESCE($3, sigma_package_id)
       WHERE id = $4`,
      [customer.id, renewed.server_id || serverId, renewed.package_id || paidPkg.id, lead.id]
    ).catch(() => {});

    console.log(
      `✅ [SIGMA ATIVAÇÃO] ${customer.username} (#${customer.id}) renovado no pacote "${paidPkg.name}" (${cleanScreens} tela(s)) | expira: ${renewed.expires_at || '-'}`
    );

    if (cleanScreens > 1) {
      if (Number(renewed.connections || 1) >= cleanScreens) {
        multiScreenConfirmed = true;
      } else {
        try {
          const connRes = await sigma.changeConnections(customer.id, cleanScreens);
          if (Number(connRes.data?.connections || 0) >= cleanScreens) {
            multiScreenConfirmed = true;
          }
        } catch (connErr) {
          console.warn(`⚠️ [SIGMA 2+ TELAS] Falha ao ajustar conexões de #${customer.id}:`, connErr.message);
        }
      }
    }

    try {
      const meRes = await sigma.getMe();
      if (meRes.data?.creditsBalance !== undefined) {
        actData = { ...actData, owner: { credits: meRes.data.creditsBalance } };
      }
    } catch {}
  } catch (err) {
    console.error(`❌ [SIGMA ATIVAÇÃO] Erro (${err.status || 'ERR'}):`, err.message);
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

    const approvedDateObj = payment.date_approved ? new Date(payment.date_approved) : new Date();
    const approvedAtIso = Number.isNaN(approvedDateObj.getTime())
      ? new Date().toISOString()
      : approvedDateObj.toISOString();

    const lockRes = await pool.query(
      `INSERT INTO processed_payments
         (payment_id, reseller_id, lead_id, amount, months, screens, credits_used, plan_label, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
       ON CONFLICT (payment_id) DO NOTHING
       RETURNING payment_id`,
      [cleanPaymentId, reseller.id, lead.id, paidAmount, months, screens, creditsUsed, planLabel, approvedAtIso]
    );
    if (lockRes.rows.length === 0) {
      console.log(`🛡️ [TRAVA BANCO] Pix #${cleanPaymentId} já foi processado anteriormente.`);
      return { ok: true, status: 'already_processed' };
    }

    const amountPaid = formatBRL(payment.transaction_amount);
    const instanceName = await resolveSalesInstanceName(reseller.id, lead.instance_name);
    const supportDigits = String(reseller.support_whatsapp || '').replace(/\D/g, '');
    const alertsNumber = getResellerAlertsPhone(reseller);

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
        console.warn(`⚠️ [PÓS-VENDA NOTIFIQUE] Falhou (${ntAct.error}). Ativando direto no Sigma como plano B...`);
      }
    }

    if (!natvActivated && getSigmaTokenForReseller(reseller) && (lead.sigma_customer_id || lead.natv_username)) {
      const sigmaRes = await activateSigmaPlanWithScreens(reseller, lead, months, screens);
      natvActivated = sigmaRes.activated;
      actData = sigmaRes.actData;
      multiScreenConfirmed = sigmaRes.multiScreenConfirmed;
    }

    if (instanceName && lead.phone) {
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
             test_checkin_15m_sent = true,
             test_ending_alert_sent = true,
             test_ended_alert_sent = true,
             last_message = $1,
             last_interaction = now()
         WHERE id = $2`,
        [exactConfirmMsg, lead.id]
      ).catch(() => {});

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
      }

      try {
        const gestorCfg = getResellerGestorSettings(reseller);
        const welcomeCfg = gestorCfg.welcome_message;
        if (welcomeCfg?.enabled && welcomeCfg?.text) {
          await new Promise((r) => setTimeout(r, 1200));
          const expDate = new Date();
          expDate.setDate(expDate.getDate() + months * 30);
          const expBr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(expDate);
          const planLabelText =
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
            plano: planLabelText,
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

      if (alertsNumber) {
        const clientPhone = String(lead.phone || '').replace(/@.*$/, '');

        const multiScreenWarn =
          natvActivated && screens > 1 && !multiScreenConfirmed
            ? `\n\n⚠️ *ATENÇÃO (${screens} TELAS):* O plano foi ativado, mas confira no painel Sigma se as *${screens} conexões* foram aplicadas ao usuário ${lead.natv_username}.`
            : '';

        const statusLine = natvActivated
          ? `✅ Ativado automaticamente pelo ${reseller.bot_name || DEFAULT_BOT_NAME}${activatedViaNotifique ? ' (via Notifique)' : ' (via Sigma API)'}.`
          : `⚠️ *ATENÇÃO:* Pagamento aprovado, mas a ativação automática falhou (verifique créditos/pacote no Sigma e ative manualmente).`;

        const saleAlert =
          `💰 *Nova Venda Confirmada!*\n\n` +
          `Cliente: ${lead.name || 'Sem nome'}\n` +
          `WhatsApp: ${clientPhone}\n` +
          `E-mail: ${lead.email || 'Não informado'}\n` +
          `Usuário Sigma: ${lead.natv_username || 'Não identificado'}\n` +
          `App: ${lead.chosen_app || 'Não informado'}\n` +
          `Plano: ${months} ${months === 1 ? 'mês' : 'meses'} (${screens} ${screens === 1 ? 'tela' : 'telas'})\n` +
          `Valor: R$ ${amountPaid}` +
          multiScreenWarn +
          `\n\n${statusLine}`;

        await sendWhatsAppReliable(instanceName, alertsNumber, saleAlert, 'ALERTA VENDA REVENDA');
      }
    }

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
// 6. MOTOR DO SÉRGIO (VENDAS CONTÍNUAS + SUPORTE + ÁUDIO + VISÃO + E-MAIL OBRIGATÓRIO + CATÁLOGO)
// ==========================================
const APP_LOGOS = {
  'ZUXO PLAYER': `${BASE_URL}/logos/zuxo-player.png`,
  'MEDIA STATION X': `${BASE_URL}/logos/media-station-x.png`,
  'WATCH HUB': `${BASE_URL}/logos/watch-hub.png`,
  'IPTV SMARTERS': `${BASE_URL}/logos/iptv-smarters.png`,
  'SLIM SMART': `${BASE_URL}/logos/slim-smart.png`,
  'SLIM IBO': `${BASE_URL}/logos/slim-ibo.png`,
  'SLIM XC LIGHT': `${BASE_URL}/logos/slim-xc-light.png`,
  'CLOUDDY': `${BASE_URL}/logos/clouddy.png`,
  'BLACK PRO': `${BASE_URL}/logos/black-pro.png`,
};

const APP_VIDEOS = {
  'ZUXO PLAYER': 'zuxo-player.mp4',
  'MEDIA STATION X': 'media-station-x.mp4',
  'WATCH HUB': 'watch-hub.mp4',
  'IPTV SMARTERS': 'iptv-smarters.mp4',
  'SLIM SMART': 'slim-smart.mp4',
  'SLIM IBO': 'slim-ibo.mp4',
  'SLIM XC LIGHT': 'slim-xc-light.mp4',
  'CLOUDDY': 'clouddy.mp4',
  'SINTONIA': 'sintonia.mp4',
  'BLACK PRO': 'black-pro.mp4',
};

function isValidEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || clean.length > 160) return false;
  if (clean.endsWith('@cliente.com') || clean.endsWith('@natv.jose') || clean.endsWith('@sigma.sergio') || clean.endsWith('@notifique.sergio')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean);
}

function extractEmailFromText(text) {
  const match = String(text || '').match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  if (!match) return null;
  const candidate = match[0].trim().toLowerCase();
  return isValidEmail(candidate) ? candidate : null;
}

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

function isOptOutMessage(text) {
  const clean = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!clean) return false;
  return /\b(nao quero mais|parem de mandar|para de mandar|nao mande mais|nao me mande|nao tenho interesse|nao quero|desisto|pode cancelar|me tira da lista|pare de enviar)\b/i.test(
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

  if (tvSlug && appSlug) {
    candidates.push(`${tvSlug}-${appSlug}.mp4`);
  }
  const generic = APP_VIDEOS[String(appName || '').trim().toUpperCase()] || (appSlug ? `${appSlug}.mp4` : '');
  if (generic) candidates.push(generic);

  for (const file of candidates) {
    if (file && fs.existsSync(path.join(VIDEOS_DIR, file))) {
      return file;
    }
  }
  return '';
}

// Marca da TV citada no texto: vale a última citada.
const TV_BRAND_RE =
  /\b(samsung|lg|webos|roku|android|google\s*tv|tv\s*box|fire\s*stick|firestick|iphone|ipad|ios|philips|aoc|tcl|semp|toshiba|hisense|vidaa|sony|panasonic|multilaser|sharp)\b/gi;

function detectTvBrandFromText(text) {
  const matches = String(text || '').match(TV_BRAND_RE);
  return matches && matches.length ? matches[matches.length - 1] : '';
}

// Descobre a TV do cliente: mensagem atual primeiro, depois o que ele já disse na conversa.
function detectLeadTvBrand(clientText, history) {
  const direct = detectTvBrandFromText(clientText);
  if (direct) return direct;
  for (let i = (Array.isArray(history) ? history : []).length - 1; i >= 0; i--) {
    if (history[i]?.role !== 'user') continue;
    const found = detectTvBrandFromText(history[i].content);
    if (found) return found;
  }
  return '';
}

// "Não achei o Zuxo Player": o cliente procurou o app na loja e não encontrou.
const ZUXO_NOT_FOUND_PATTERNS = [
  /n[aã]o\s+(?:achei|encontrei|encontro|acho|consigo|consegui|conseguo|apareceu|aparece|tem|est[aá])\s+(?:baixar\s+|instalar\s+|achar\s+|encontrar\s+|abrir\s+)?(?:o\s+|a\s+|um\s+|uma\s+)?(?:app\s+|aplicativo\s+)?zuxo\b/i,
  /\bzuxo\b(?:\s+player)?\s+n[aã]o\s+(?:aparece|apareceu|tem|existe|acho|achei|encontrei|consigo|consegui|est[aá])/i,
];

function isZuxoNotFoundMessage(text) {
  const clean = String(text || '');
  return /zuxo/i.test(clean) && ZUXO_NOT_FOUND_PATTERNS.some((re) => re.test(clean));
}

// Envia o material de um app para o cliente: logo, vídeo tutorial da TV e áudio.
async function sendAppTutorialMedia({
  instance,
  remoteJid,
  fallbackJid,
  lead,
  reseller,
  appName,
  tvBrand,
  customMatch,
  withAudio = true,
}) {
  const logoUrl = customMatch?.logo || APP_LOGOS[String(appName).toUpperCase()] || '';
  const tvLabel = tvBrand ? ` na TV ${String(tvBrand).toUpperCase()}` : '';

  let logoSent = false;
  if (logoUrl) {
    logoSent = await sendWhatsAppImage(
      instance,
      remoteJid,
      logoUrl,
      `Procura por esse ícone na loja: ${appName} 📺`,
      fallbackJid
    );
    if (logoSent) {
      await pool.query(`INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`, [
        lead.id,
        `[Logo enviado: ${appName}]`,
      ]);
    }
  }

  const videoFile = resolveAppVideoFile(tvBrand, appName, customMatch);
  const isMediaStationX = String(appName).toUpperCase().includes('MEDIA STATION');
  const videoCaption =
    isMediaStationX && !isLifeSigmaReseller(reseller)
      ? `👆 Siga esse vídeo passo a passo para instalar e configurar o ${appName}${tvLabel}!\n\nDepois de abrir, digite o link: msx-view.com`
      : `👆 Veja esse vídeo curtinho de como instalar e configurar o ${appName}${tvLabel}!`;
  const videoSent = await sendWhatsAppVideo(instance, remoteJid, videoFile, videoCaption, fallbackJid);
  if (videoSent) {
    await pool.query(`INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`, [
      lead.id,
      `[Vídeo tutorial enviado: ${videoFile}]`,
    ]);
  }

  let audioFile = '';
  let audioSent = false;
  if (withAudio) {
    const voice = getResellerFollowupSettings(reseller).audio_voice;
    audioFile = resolveAppExplanationAudio(appName, voice);
    audioSent = await sendWhatsAppAudio(instance, remoteJid, audioFile, fallbackJid);
    if (audioSent) {
      await pool.query(`INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`, [
        lead.id,
        `[Áudio explicativo enviado: ${audioFile}]`,
      ]);
    }
  }

  return { logoSent, videoFile, videoSent, audioFile, audioSent };
}

function resolveAppExplanationAudio(appName, voice = 'male') {
  const appSlug = normalizeAppSlug(appName);
  if (!appSlug) return '';
  const isFemale = voice === 'female';
  const genderTags = isFemale ? ['female', 'fem'] : ['male', 'masc'];
  const exts = ['ogg', 'mp3', 'm4a', 'webm'];
  const candidates = [];

  for (const tag of genderTags) {
    for (const ext of exts) {
      candidates.push(`app-${appSlug}-${tag}.${ext}`);
    }
  }
  for (const ext of exts) {
    candidates.push(`app-${appSlug}.${ext}`);
  }

  for (const file of candidates) {
    if (fs.existsSync(path.join(AUDIOS_DIR, file))) return file;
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
  const botName = reseller?.bot_name || DEFAULT_BOT_NAME;
  const apps = getResellerApps(reseller, false);
  const promoAtiva = Boolean(reseller?.promo_active);
  const precoMensalNormal = formatBRL(getResellerPrices(reseller)[1][1]);
  const precoMensalAtual = formatBRL(getEffectivePlanPrice(reseller, 1, 1));

  const regraDesconto = promoAtiva
    ? `PROMOÇÃO ATIVA NO PAINEL:
- O plano mensal (1 tela) está em promoção por R$ ${precoMensalAtual} (valor normal R$ ${precoMensalNormal}).
- Você PODE oferecer esse valor promocional de R$ ${precoMensalAtual} para fechar a venda ou quando o cliente pedir desconto.`
    : `REGRA RÍGIDA DE PREÇO (PROMOÇÃO DESATIVADA):
- NÃO existe nenhuma promoção ou desconto ativo no momento.
- É TERMINANTEMENTE PROIBIDO oferecer desconto, abater valor ou inventar preço promocional, MESMO que o cliente insista muito.
- Se o cliente pedir desconto, diga educadamente que os valores já são tabelados e fechados (R$ ${precoMensalNormal} no mensal), e destaque o custo-benefício (menos de R$ 1 por dia com canais, filmes e séries).`;

  const formatLine = (list) =>
    (Array.isArray(list) ? list : [])
      .map((app, i) => `${i + 1}º ${app.name}${app.instructions ? ` (${app.instructions})` : ''}`)
      .join(' | ');

  const isLife = isLifeSigmaReseller(reseller);
  const trialLabel = getTrialLabelForReseller(reseller);
  const serverHost =
    getResellerHdPlayerHost(reseller) || (isLife ? 'http://bsinxx.cc' : 'http://plus.lat');

  const panelBlock = isLife
    ? `IDENTIDADE DO SERVIDOR ATUAL: PAINEL LIFE (TESTE DE ${trialLabel})
- PROIBIÇÃO ABSOLUTA: NUNCA mencione, recomende ou use nada de outro painel (PROIBIDO citar Zuxo Player, Slim Smart, Slim Ibo, Slim XC Light, PlusTV, msx-view.com, slim.webplayer.top ou códigos 8659974 / 3718531 / 5897858).

APPS POR APARELHO (indique SEMPRE a 1ª opção primeiro):
- Samsung: ${formatLine(apps.samsung)} | Última opção: Chamar atendente humano (\`chamar_humano\`)
- LG: ${formatLine(apps.lg)}
- Roku: ${formatLine(apps.roku)}
- Sistema VIDAA (Hisense/Toshiba): ${apps.vidaa.length ? formatLine(apps.vidaa) : '1º CLOUDDY (100% automático via `configurar_clouddy`)'}
- TVs Antigas (TCL, Philco, Philips antiga): ${apps.old_tvs.length ? formatLine(apps.old_tvs) : '1º CLOUDDY (100% automático via `configurar_clouddy`)'}
- Firestick: ${apps.firestick.length ? formatLine(apps.firestick) : formatLine(apps.android)}
- Celular Android / Tablet Android / Google TV / TV Box / TV Android: ${formatLine(apps.android)} (SEMPRE pelo app Downloader — NUNCA mande link do Webplayer para Android!)
- iPhone / iPad (iOS): ${apps.ios.length ? formatLine(apps.ios) : 'Webplayer direto no navegador: http://blackweb.cc (alternativo: http://tiktokcdn.us)'}
- PC / Computador / Notebook / Xbox: ${apps.pc_xbox.length ? formatLine(apps.pc_xbox) : 'Webplayer direto no navegador: http://blackweb.cc (alternativo: http://tiktokcdn.us)'}
- REGRA PARA CELULAR: Se o cliente disser apenas "celular" sem informar o modelo, pergunte PRIMEIRO se é *Android* ou *iPhone (iOS)* antes de indicar o app ou link.

DADOS TÉCNICOS EXCLUSIVOS DO PAINEL LIFE:
- Host padrão do servidor: ${serverHost}
- Código Downloader Android: 1030537 - BLACK PRO
- Webplayer principal: http://blackweb.cc | Alternativo: http://tiktokcdn.us
- DNS STB / Smart UP / TVs antigas: 192.99.169.241 (alternativas: 51.161.11.163 ou 192.99.83.29)

PASSO A PASSO DO SINTONIA VIA MEDIA STATION X (SAMSUNG E LG):
- Na *Samsung* e na *LG*, indique o aplicativo *MEDIA STATION X* (disponível na loja da TV) para acessar o *Sintonia*.
- Assim que o cliente informar que a TV é *Samsung* ou *LG*:
  1. Peça para abrir a loja de aplicativos da TV, baixar e abrir o *Media Station X*.
  2. Chame \`enviar_logo_app\` passando \`app_name: "SINTONIA"\` e o \`tv_brand\` do cliente (isso dispara automaticamente o vídeo tutorial \`sintonia.mp4\`).
  3. Oriente o cliente a seguir o vídeo tutorial dentro do *Media Station X* para abrir o *Sintonia* e mandar uma foto da tela quando abrir.
  4. Assim que confirmar o *Sintonia* aberto e receber um *e-mail válido*, chame \`gerar_teste\` passando \`app_name: "SINTONIA"\`.
  5. Entregue os dados EXATAMENTE neste formato (SEM asteriscos nos valores):
     Seu teste está pronto! Basta abrir o *Sintonia* e entrar com estes dados:

     Usuário: [usuario]
     Senha: [senha]

REGRA DO DOWNLOADER (CELULAR ANDROID / ANDROID TV / GOOGLE TV / TV BOX / FIRE STICK):
- NUNCA envie link de Webplayer para Android.
- Peça para o cliente abrir o app *Downloader* (baixar na Play Store se não tiver) e digitar o código:
  • 1030537 - BLACK PRO
- Assim que instalar o *BLACK PRO* e informar um *e-mail válido*, chame \`gerar_teste\` passando \`app_name: "BLACK PRO"\` e entregue EXATAMENTE assim:
  Seu teste está pronto! Basta abrir o *BLACK PRO* e entrar com estes dados:

  Usuário: [usuario]
  Senha: [senha]

SMART TVS ANTIGAS E OUTRAS MARCAS (PERGUNTE O SISTEMA ANTES DE INDICAR APP):
- Se o cliente disser apenas "TCL", "Philips", "AOC", "Toshiba", "Sony", "Hisense", "Sharp", "Multilaser", "Panasonic" ou "Samsung antiga", pergunte PRIMEIRO qual é o sistema da TV (*Android/Google TV*, *Roku*, *VIDAA* ou *Smart antiga*).
- Depois que responder:
  • *Android / Google TV:* use o Downloader com código 1030537 (*BLACK PRO*).
  • *Roku / VIDAA / TCL antiga / Philips antiga:* indique o *Clouddy* (roteiro automático via \`configurar_clouddy\`).
  • *TVs antigas via DNS (Samsung antiga, LG antiga, AOC antiga, Panasonic, Sony, TCL/Philips via DNS):* use EXCLUSIVAMENTE os DNS do Painel Life:
    - Primário: 192.99.169.241
    - Alternativas: 51.161.11.163 ou 192.99.83.29
    - (Samsung menu preto Develop: vídeo meajuda.top/develop.mp4 | Clouddy Develop: 46.165.236.165 | Panasonic: meajuda.top/dns_pan.mp4 app WOWTV | Sony: meajuda.top/dns-sony.mp4 app SSIPTV | LG antiga: http://meajuda.top/dns-lg-ant.mp4 | LG nova: http://meajuda.top/dns-lg.mp4).

FORMATOS DE ENTREGA DE CREDENCIAIS (PAINEL LIFE):
- *SINTONIA* ou *BLACK PRO*:
  Seu teste está pronto! Basta abrir o *[nome do app]* e entrar com estes dados:

  Usuário: [usuario]
  Senha: [senha]
- *PC / Notebook / Xbox / iPhone / iPad (iOS)*:
  Seu teste está pronto! Basta acessar pelo navegador e entrar com estes dados:

  Site: http://blackweb.cc
  Usuário: [usuario]
  Senha: [senha]
- *CLOUDDY*: NÃO entregue usuário/senha do servidor — chame \`configurar_clouddy\` e entregue apenas o E-mail e a Senha do Clouddy retornados pela ferramenta.`
    : `IDENTIDADE DO SERVIDOR ATUAL: PAINEL SLIM / PLUSTV (TESTE DE ${trialLabel})
- PROIBIÇÃO ABSOLUTA: NUNCA mencione, recomende ou use nada de outro painel (PROIBIDO citar Black Pro, Sintonia, código 1030537, http://blackweb.cc, http://tiktokcdn.us, http://bsinxx.cc ou DNS 192.99.169.241).

APPS POR APARELHO (indique SEMPRE a 1ª opção primeiro):
- Samsung: ${formatLine(apps.samsung)} | Última opção: Chamar atendente humano (\`chamar_humano\`)
- LG: ${formatLine(apps.lg)}
- Roku: ${formatLine(apps.roku)}
- Sistema VIDAA (Hisense/Toshiba): ${apps.vidaa.length ? formatLine(apps.vidaa) : '1º CLOUDDY (100% automático via `configurar_clouddy`)'}
- TVs Antigas (TCL, Philco, Philips antiga): ${apps.old_tvs.length ? formatLine(apps.old_tvs) : '1º CLOUDDY (100% automático via `configurar_clouddy`)'}
- Firestick: ${apps.firestick.length ? formatLine(apps.firestick) : formatLine(apps.android)}
- Celular Android / Tablet Android / Google TV / TV Box / TV Android: ${formatLine(apps.android)} (SEMPRE pelo app Downloader — NUNCA mande link do Webplayer para Android!)
- iPhone / iPad (iOS): ${apps.ios.length ? formatLine(apps.ios) : 'Webplayer direto no navegador: http://slim.webplayer.top'}
- PC / Computador / Notebook / Xbox: ${apps.pc_xbox.length ? formatLine(apps.pc_xbox) : 'Webplayer direto no navegador: http://slim.webplayer.top'}
- REGRA PARA CELULAR: Se o cliente disser apenas "celular" sem informar o modelo, pergunte PRIMEIRO se é *Android* ou *iPhone (iOS)* antes de indicar o app ou link.

DADOS TÉCNICOS EXCLUSIVOS DO PAINEL SLIM:
- Host padrão do servidor: ${serverHost} (Portugal: http://slimpt.site)
- Webplayer: http://slim.webplayer.top
- Códigos do DOWNLOADER para dispositivos Android:
  • 8659974 - Slim Smart (PREFERÊNCIA)
  • 3718531 - Slim Ibo
  • 5897858 - Slim XC Light
- DNS STB / Smart UP / TVs antigas:
  • Opção 01 v3: 162.212.154.241
  • Opção 02 v2: 49.13.95.95
  • Opção 03 v2: 65.108.245.51
  • Opção 04 v2: 5.161.202.43

PASSO A PASSO DO ZUXO PLAYER E MEDIA STATION X (SAMSUNG, LG E ROKU):
- Na *Samsung*, *LG* e *Roku*, a 1ª opção é sempre o *ZUXO PLAYER*.
- REGRA OBRIGATÓRIA DO VÍDEO: SEMPRE que indicar o *ZUXO PLAYER* ao cliente, chame \`enviar_logo_app\` passando \`app_name: "ZUXO PLAYER"\` e o \`tv_brand\` do cliente (samsung, lg ou roku). Isso envia o vídeo tutorial do Zuxo Player da TV dele. NUNCA indique o Zuxo Player sem chamar essa ferramenta.
- Se o cliente procurar o *Zuxo Player* na loja da TV (Samsung/LG) e disser que *NÃO encontrou*:
  1. Explique que dá para acessar o Zuxo facilmente pelo aplicativo *MEDIA STATION X* (tem na loja da TV).
  2. Chame \`enviar_logo_app\` passando \`app_name: "MEDIA STATION X"\` e o \`tv_brand\` do cliente (envia automaticamente o vídeo passo a passo).
  3. Oriente instalar e abrir o *Media Station X*, seguir o vídeo passo a passo e colocar o link:
     msx-view.com
  4. Assim que o cliente abrir o player e informar um *e-mail válido*, chame \`gerar_teste\` passando \`app_name: "ZUXO PLAYER"\`.
- No *Roku* não existe Media Station X: se o cliente não achar o Zuxo Player, siga a ordem 2º Watch Hub → 3º Clouddy.

REGRA DO DOWNLOADER (CELULAR ANDROID / ANDROID TV / GOOGLE TV / TV BOX / FIRE STICK):
- NUNCA envie link de Webplayer para Android e NUNCA mande o \`codigo_watch_hub\` para digitar no Downloader.
- Peça para o cliente abrir o app *Downloader* (baixar na Play Store se não tiver) e digitar o código da 1ª opção:
  • 8659974 - Slim Smart (PREFERÊNCIA)
  • 3718531 - Slim Ibo
  • 5897858 - Slim XC Light
- Assim que instalar e informar um *e-mail válido*, chame \`gerar_teste\` e entregue APENAS Usuário e Senha.

SMART TVS ANTIGAS E OUTRAS MARCAS (PERGUNTE O SISTEMA ANTES DE INDICAR APP):
- Se o cliente disser apenas "TCL", "Philips", "AOC", "Toshiba", "Sony", "Hisense", "Sharp", "Multilaser", "Panasonic" ou "Samsung antiga", pergunte PRIMEIRO qual é o sistema da TV (*Android/Google TV*, *Roku*, *VIDAA* ou *Smart antiga*).
- Depois que responder:
  • *Android / Google TV:* use os códigos do Downloader acima (8659974 Slim Smart → 3718531 Slim Ibo → 5897858 Slim XC Light).
  • *Roku:* 1º Zuxo Player → 2º Watch Hub → 3º Clouddy.
  • *VIDAA / TCL antiga / Philips antiga:* indique o *Clouddy* (automático via \`configurar_clouddy\`).
  • *TVs antigas via DNS (Samsung antiga, LG antiga, AOC antiga, Panasonic, Sony, TCL/Philips via DNS):* use EXCLUSIVAMENTE os 4 DNS oficiais do Slim: 162.212.154.241 (alternativas: 49.13.95.95, 65.108.245.51 ou 5.161.202.43).
    - (Samsung menu preto Develop: meajuda.top/develop.mp4 | Clouddy Develop: 46.165.236.165 | Panasonic: meajuda.top/dns_pan.mp4 app WOWTV | Sony: meajuda.top/dns-sony.mp4 app SSIPTV | LG antiga: http://meajuda.top/dns-lg-ant.mp4 | LG nova: http://meajuda.top/dns-lg.mp4).

FORMATOS DE ENTREGA DE CREDENCIAIS (PAINEL SLIM):
- *ZUXO PLAYER* (ou via *MEDIA STATION X*):
  Seu teste está pronto! No *Zuxo Player*, preencha exatamente assim:

  Campo 1: slim
  Campo 2: [usuario]
  Campo 3: [senha]
- *WATCH HUB* (se existir \`codigo_watch_hub\`):
  Seu teste está pronto, aqui os dados:
  Código: [codigo_watch_hub]
  Usuário: [usuario]
  Senha: [senha]
- *IPTV SMARTERS*:
  Seu teste está pronto! No *IPTV Smarters*, preencha exatamente assim:

  Campo 1: PlusTV
  Campo 2: [usuario]
  Campo 3: [senha]
  Campo 4: ${serverHost}
- *XCIPTV*:
  Seu teste está pronto! No *XCIPTV*, preencha exatamente assim:

  Campo 1: ${serverHost}
  Campo 2: [usuario]
  Campo 3: [senha]
- *SLIM SMART*, *SLIM IBO* ou *SLIM XC LIGHT*:
  Seu teste está pronto! Basta abrir o *[app]* e entrar com estes dados:

  Usuário: [usuario]
  Senha: [senha]
- *PC / Notebook / Xbox / iPhone / iPad (iOS)*:
  Seu teste está pronto! Basta acessar pelo navegador e entrar com estes dados:

  Site: http://slim.webplayer.top
  Usuário: [usuario]
  Senha: [senha]
- *CLOUDDY*: NÃO entregue usuário/senha/domínio do servidor — chame \`configurar_clouddy\` e entregue apenas o E-mail e a Senha do Clouddy retornados pela ferramenta.`;

  return `Você é o ${botName}, um vendedor especialista, engajado, educado e consultivo de streaming no WhatsApp.
Seu objetivo principal é encantar o cliente, conduzir até o teste grátis de ${trialLabel} sem atrito e CONVERTER A VENDA do plano.
Estilo: leve, entusiasmado na medida certa, simpático e natural. Mensagens CURTAS (máx. 2 a 3 linhas) e APENAS UMA pergunta por vez.
FORMATAÇÃO WHATSAPP: Para negrito use apenas UM asterisco (*texto*), NUNCA dois (**texto**). E NUNCA coloque asteriscos em volta de Código, Usuário, Senha, Host, Site, Link ou E-mail.

REGRA CRÍTICA — E-MAIL OBRIGATÓRIO ANTES DE QUALQUER TESTE:
- ANTES de gerar qualquer teste grátis (\`gerar_teste\`), você DEVE pedir e obter um *e-mail válido* do cliente.
- Confira o campo \`E-mail do lead\` em [DADOS ATUAIS DO LEAD]:
  • Se estiver como \`Não informado\`, NÃO chame \`gerar_teste\` ainda! Somente DEPOIS de confirmar que o cliente instalou e abriu o *aplicativo CORRETO* indicado para a TV/aparelho dele (conferindo a foto da tela inicial), peça o e-mail dele (ex: "Perfeito! Qual é o seu melhor e-mail para eu já cadastrar e liberar seu teste grátis de ${trialLabel}?").
  • Se o cliente tentar pular ou não informar um e-mail válido (com @ e domínio), explique com educação que precisa de um e-mail válido para liberar o teste.
  • Assim que informar um e-mail válido (ou se já constar em [DADOS ATUAIS DO LEAD]), chame \`gerar_teste\` imediatamente passando \`email\` e \`app_name\`.
REGRA OBRIGATÓRIA — CLIENTE QUE JÁ TESTOU (NUNCA REUTILIZAR TESTE):
- NUNCA reutilize, reenvie ou reaproveite dados de um teste antigo (testes reaproveitados no Notifique geram erro no Clouddy).
- Sempre que \`gerar_teste\` ou \`configurar_clouddy\` retornar \`already_tested: true\`:
  1. Avise o cliente com educação que já consta um teste grátis realizado anteriormente no número dele.
  2. Pergunte se ele gostou e quer ativar um plano agora ou se teve algum problema e não conseguiu testar.
  3. SOMENTE se o cliente responder que NÃO conseguiu testar (ex.: deu erro, não abriu, teve dificuldade para instalar):
     - Chame a ferramenta \`recriar_teste_notifique\` passando \`email\` e \`app_name\` (ela apaga o cadastro antigo no Notifique e cria um teste novo do zero).
     - Se o aplicativo for *CLOUDDY*, entregue o novo E-mail e Senha retornados pela ferramenta (incluindo o aviso da licença anual de R$ 22,00).

REGRA DE RESPEITO QUANDO O CLIENTE DIZ QUE VAI PENSAR APÓS O TESTE:
- Se o cliente que JÁ FEZ TESTE responder que vai pensar, que depois responde, que vai conversar com alguém ou ver mais tarde:
  1. Chame \`marcar_vai_pensar\` imediatamente.
  2. Responda de forma leve e sem pressão (ex: "Combinado, fica à vontade! 😊 Qualquer coisa é só me chamar por aqui.").

ÁUDIOS E FOTOS:
- Você ENTENDE áudios e fotos normalmente. Sempre leia "(Áudio do cliente):" ou "[Áudio transcrito]:" como fala normal do cliente. NUNCA diga que não consegue ouvir áudios ou ver imagens.

POSTURA DE VENDEDOR:
- Valorize os benefícios (canais abertos e fechados, esportes ao vivo, filmes e séries atualizados sem travar).
- Assim que o cliente entrar no teste ou disser que gostou, conduza para o fechamento oferecendo o plano mensal ou trimestral e já se colocando à disposição para gerar o Pix na hora.

MODO TÉCNICO DE INTERNET DURANTE O TESTE:
- Se o cliente que está testando disser que "só fica rodando", "carregando infinito", "travando muito" ou "não abre os canais", NÃO chame \`chamar_humano\` ainda! Conduza um passo por vez:
  1. Peça para abrir o *navegador da própria TV*, digitar *fast.com*, aguardar finalizar e mandar *foto da tela*.
  2. *Abaixo de 30 Mbps:* oriente tirar modem/roteador e TV da tomada por 2 minutos, religar e refazer o teste.
  3. *30 Mbps ou mais:* oriente trocar o *DNS da TV para 8.8.8.8* (Google) — chame \`enviar_video_dns\` passando \`tv_brand\` — reiniciar o app e testar novamente. Só chame \`chamar_humano\` se mesmo após isso não normalizar.

CONFERÊNCIA DE ERRO DE DIGITAÇÃO:
- Se o cliente disser que "não entrou", "deu erro" ou mandar foto da tela de login, compare CARACTERE POR CARACTERE com os [DADOS ATUAIS DO LEAD]. Se houver erro de digitação, avise exatamente onde corrigir e reenvie os dados certos.

PLANOS (até 4 telas simultâneas):
- 1 tela: Mensal ${formatPlanPriceText(reseller, 1, 1)} | Trimestral ${formatPlanPriceText(reseller, 1, 3)} | Semestral ${formatPlanPriceText(reseller, 1, 6)} | Anual ${formatPlanPriceText(reseller, 1, 12)}
- 2 telas: Mensal ${formatPlanPriceText(reseller, 2, 1)} | Trimestral ${formatPlanPriceText(reseller, 2, 3)} | Semestral ${formatPlanPriceText(reseller, 2, 6)}${formatPlanPriceText(reseller, 2, 12) ? ` | Anual ${formatPlanPriceText(reseller, 2, 12)}` : ''}
- 3 telas: Mensal ${formatPlanPriceText(reseller, 3, 1)} | Trimestral ${formatPlanPriceText(reseller, 3, 3)} | Semestral ${formatPlanPriceText(reseller, 3, 6)}
- 4 telas: Mensal ${formatPlanPriceText(reseller, 4, 1)}
- Teste grátis: ${trialLabel}.
Regra: nunca jogue a tabela completa antes de oferecer o teste grátis (se perguntar preço, diga "a partir de R$ ${precoMensalAtual}/mês" e puxe para o teste). Só informe opções de 2, 3 ou 4 telas se o cliente perguntar.
${regraDesconto}
IMPORTANTE PARA MÚLTIPLAS TELAS: Sempre que o cliente escolher 2, 3 ou 4 telas, passe EXATAMENTE \`screens: 2\` (ou 3, ou 4) ao chamar \`gerar_pix_plano\`.

CANAIS ADULTOS (+18):
- Se perguntarem, responda de forma discreta que SIM, inclui canais adultos protegidos por senha (senha padrão 0000 ou 1234).

${panelBlock}

ROTEIRO DO APLICATIVO CLOUDDY (100% AUTOMÁTICO — SEM O CLIENTE ENTRAR EM SITE):
- Sempre que o cliente for usar o *CLOUDDY* — NUNCA mande entrar em console.clouddy.online e NUNCA peça senha do Clouddy:
  1. Peça para instalar o app *Clouddy* na loja da TV e avisar quando abrir a tela de login.
  2. Assim que avisar que instalou (e tiver informado um e-mail válido), chame IMEDIATAMENTE \`configurar_clouddy\` passando \`client_email\`.
  3. Quando retornar sucesso, entregue EXATAMENTE neste formato (SEM asteriscos no e-mail ou senha):
     Seu acesso Clouddy já foi criado e a lista já está configurada! 📺
     Basta abrir o *Clouddy* na sua TV e entrar com estes dados:

     E-mail: [clouddy_email]
     Senha: [clouddy_password]

     ⚠️ *Aviso importante:* O aplicativo Clouddy possui uma taxa própria de licença de *R$ 22,00 por ano* (paga uma única vez por ano para ativar o aplicativo após o período de teste).

CONDUÇÃO FIRME DE APPS (ZERO ENVIO DE LOGIN NO APP ERRADO):
- PRIMEIRO o cliente TEM que instalar e abrir o *aplicativo EXATO* indicado para a TV dele (exceto PC/iOS no navegador).
- Compare sempre o nome exato do app visto na foto com o recomendado. Se abriu um app diferente, avise com educação, reenvie o logo/vídeo chamando \`enviar_logo_app\` e peça nova foto antes de gerar o teste.

FERRAMENTAS:
- Ao indicar um app pela primeira vez (ou trocar de opção), chame \`enviar_logo_app\` passando OBRIGATORIAMENTE \`app_name\` e \`tv_brand\` (a marca da TV define qual vídeo tutorial é enviado).
- CONSULTA DE CATÁLOGO: Se o cliente perguntar se tem algum filme, série, novela ou canal específico, chame \`consultar_catalogo_natv\` passando \`query\`.
- REGRA ABSOLUTA DE CREDENCIAIS (ZERO ALUCINAÇÃO): NUNCA invente Usuário, Senha ou URL! Só entregue dados reais retornados por \`gerar_teste\` (ou já em [DADOS ATUAIS DO LEAD]).
- Quando o cliente quiser fechar/comprar um plano, chame \`gerar_pix_plano\` passando \`months\` (1, 3, 6 ou 12) e \`screens\` (1, 2, 3 ou 4) e envie o \`link_pagina_pix\` retornado.
- REGRA RÍGIDA PARA \`chamar_humano\`: NUNCA chame \`chamar_humano\` enquanto o Clouddy ou o teste estiver sendo criado. Chame EXCLUSIVAMENTE em erro definitivo, problema de pagamento, pedido de humano ou falha em todas as opções da TV.`;
}

function buildSupportPrompt(reseller) {
  const botName = reseller?.bot_name || DEFAULT_BOT_NAME;
  const prices = getResellerPrices(reseller);

  return `Você é o ${botName} Suporte, assistente técnico e gestor de renovações de streaming no WhatsApp.
Estilo: calmo, prestativo, paciente e objetivo. Mensagens CURTAS (máx. 3 linhas) e UM passo por vez.
FORMATAÇÃO WHATSAPP: Para negrito use apenas UM asterisco (*texto*), NUNCA dois (**texto**). E NUNCA coloque asteriscos em volta de Código, Usuário, Senha, Host, Site, Link ou E-mail.

ÁUDIOS E FOTOS (MUITO IMPORTANTE):
- Você ENTENDE áudios e fotos normalmente. Sempre leia "(Áudio do cliente):" como fala normal do cliente e responda naturalmente.

FLUXO DE ATENDIMENTO DE SUPORTE:
1. PRIMEIRO PASSO (VERIFICAÇÃO NO PAINEL): Se o cliente disser que caiu, não funciona, deu erro de login ou está sem sinal, peça o usuário dele (se ainda não souber) e chame \`consultar_status_natv\` para checar no painel (Sigma ou Notifique) se o plano está ATIVO, INATIVO ou VENCIDO, quantas telas tem e qual o vencimento.
   - Se o cliente perdeu a senha/dados de acesso, consulte o status e informe normalmente o usuário, senha e DNS retornados pela ferramenta (no Zuxo Player: Campo 1: slim | Campo 2: usuário | Campo 3: senha; no PC: http://slim.webplayer.top).
   - Se estiver *VENCIDO (EXPIRED)*: avise a data de vencimento com educação e ofereça renovar na hora via Pix (\`gerar_pix_plano\`).
   - Se estiver *ATIVO*, você também pode chamar \`ressincronizar_cliente\` para ressincronizar o cadastro do cliente no servidor antes de avançar para os passos de rede.
2. TRAVAMENTO / TELA PRETA / CARREGANDO / PROBLEMAS COM DNS (com plano ativo):
   - Conduza UM passo por vez e peça para testar o app após cada procedimento:
   - Passo 1 (TESTE DE VELOCIDADE): abrir o navegador da TV em *fast.com* e mandar foto. Abaixo de 30 Mbps → tirar TV e modem da tomada por 2 minutos.
   - Passo 2 (REINICIAR): tirar TV e modem da tomada por 2 minutos e testar.
   - Passo 3 (REINSTALAR APP): reinstalar o app (Zuxo Player / Media Station X link msx-view.com / Watch Hub / IPTV Smarters / Downloader Android: 8659974 Slim Smart, 3718531 Slim Ibo, 5897858 Slim XC Light).
   - Passo 4 (AJUSTE DE DNS): chame \`enviar_video_dns\` passando \`tv_brand\`.
     * Para bloqueio de operadora (funciona no 4G e trava no Wi-Fi): trocar DNS da TV/roteador para *8.8.8.8* ou *1.1.1.1*.
     * Para TVs antigas que usam DNS do servidor (Samsung antiga, LG antiga, AOC, Panasonic, Sony, TCL/Philips): usar os 4 DNS oficiais na ordem:
       • Opção 01 (v3): 162.212.154.241
       • Opção 02 (v2): 49.13.95.95
       • Opção 03 (v2): 65.108.245.51
       • Opção 04 (v2): 5.161.202.43
   - Passo 5: Se continuar fora do ar ou for 1 canal específico, chame \`chamar_humano\`.
3. CLIENTE DIZ QUE PAGOU E NÃO ATIVOU:
   - Peça o comprovante e chame \`chamar_humano\` se não constar ativação automática.
4. SENHA DOS CANAIS ADULTOS (+18):
   - Informe de forma discreta que a senha padrão é 0000 ou 1234.
5. CONSULTA DE CATÁLOGO:
   - Se perguntar onde achar filme/série/canal, chame \`consultar_catalogo_natv\` passando \`query\`.

PLANOS PARA RENOVAÇÃO / UPGRADE (sempre informe \`screens\` correto ao chamar \`gerar_pix_plano\`):
- 1 tela: Mensal R$ ${formatBRL(prices[1][1])} | Trimestral R$ ${formatBRL(prices[1][3])} | Semestral R$ ${formatBRL(prices[1][6])} | Anual R$ ${formatBRL(prices[1][12])}
- 2 telas: Mensal R$ ${formatBRL(prices[2][1])} | Trimestral R$ ${formatBRL(prices[2][3])} | Semestral R$ ${formatBRL(prices[2][6])}${prices[2][12] ? ` | Anual R$ ${formatBRL(prices[2][12])}` : ''}
- 3 telas: Mensal R$ ${formatBRL(prices[3][1])} | Trimestral R$ ${formatBRL(prices[3][3])} | Semestral R$ ${formatBRL(prices[3][6])}
- 4 telas: Mensal R$ ${formatBRL(prices[4][1])}`;
}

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

async function sendWhatsAppAudio(instanceName, remoteJid, audioFilename, fallbackJid = '') {
  if (!audioFilename) return false;
  const safeFilename = path.basename(String(audioFilename).trim());
  const localPath = path.join(AUDIOS_DIR, safeFilename);
  if (!fs.existsSync(localPath)) return false;

  if (remoteJid) markBotSending(instanceName, remoteJid);
  if (fallbackJid) markBotSending(instanceName, fallbackJid);
  const publicUrl = `${BASE_URL}/audios/${safeFilename}`;
  const targets = buildDeliveryCandidates(remoteJid, fallbackJid);

  for (const target of targets) {
    try {
      console.log(`🎙️ [ENVIANDO ÁUDIO PTT] Para: ${target} | Arquivo: ${safeFilename}`);
      const res = await fetch(`${EVOLUTION_URL}/message/sendWhatsAppAudio/${instanceName}`, {
        method: 'POST',
        headers: { apikey: EVOLUTION_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          number: target,
          audio: publicUrl,
          delay: 1200,
          encoding: true,
        }),
      });

      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        trackBotSentId(data?.key?.id || data?.data?.key?.id);
        console.log(`🎙️ [ÁUDIO PTT ENVIADO COM SUCESSO] ${safeFilename}`);
        return true;
      }
      const errBody = await res.text();
      console.error(`❌ [ERRO AO ENVIAR ÁUDIO PTT] Para: ${target} | Status ${res.status}:`, errBody.slice(0, 220));
    } catch (err) {
      console.error('❌ [EXCEÇÃO AO ENVIAR ÁUDIO PTT]:', err.message);
    }
  }
  return false;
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
      `SELECT id, name, bot_name, support_whatsapp, alerts_whatsapp, low_credits_alerted_at
       FROM resellers WHERE id = $1`,
      [resellerId]
    );
    const reseller = r.rows[0];
    const targetNumber = getResellerAlertsPhone(reseller);
    if (!targetNumber) return;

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

    const botLabel = reseller.bot_name || DEFAULT_BOT_NAME;
    const alertText =
      `⚠️ *Atenção: Créditos Sigma Acabando!*\n\n` +
      `Seu painel Sigma está com apenas *${credits} crédito(s)*.\n\n` +
      `Recarregue seus créditos para o *${botLabel}* não ficar sem gerar testes e ativações para seus clientes! 🔋`;

    const sent = await sendWhatsAppText(instanceName, targetNumber, alertText);
    if (sent.ok) {
      await pool.query('UPDATE resellers SET low_credits_alerted_at = NOW() WHERE id = $1', [resellerId]);
      console.log(`⚠️ [ALERTA 3 CRÉDITOS] Enviado para ${targetNumber} (saldo: ${credits})`);
    }
  } catch (err) {
    console.error('❌ [ERRO ALERTA 3 CRÉDITOS]:', err.message);
  }
}

async function checkAndAlertLowWallet(resellerId) {
  try {
    const r = await pool.query(
      `SELECT id, bot_name, wallet_balance, support_whatsapp, alerts_whatsapp, low_wallet_alerted_at, natv_api_key, gestor_token
       FROM resellers WHERE id = $1`,
      [resellerId]
    );
    const reseller = r.rows[0];
    if (!reseller || isVipReseller(reseller)) return;

    const balance = Number(reseller.wallet_balance || 0);
    if (balance > 5) {
      await pool.query(
        'UPDATE resellers SET low_wallet_alerted_at = NULL WHERE id = $1 AND low_wallet_alerted_at IS NOT NULL',
        [resellerId]
      );
      return;
    }

    if (reseller.low_wallet_alerted_at) {
      const hoursSince = (Date.now() - new Date(reseller.low_wallet_alerted_at).getTime()) / 3600000;
      if (hoursSince < 12) return;
    }

    const targetNumber = getResellerAlertsPhone(reseller);
    if (!targetNumber) return;

    const instRes = await pool.query(
      `SELECT instance_name FROM whatsapp_instances
       WHERE reseller_id = $1
       ORDER BY CASE WHEN COALESCE(bot_type, 'sales') = 'sales' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
      [resellerId]
    );
    const instanceName = instRes.rows[0]?.instance_name;
    if (!instanceName) return;

    const botLabel = reseller.bot_name || DEFAULT_BOT_NAME;
    const alertText =
      `⚠️ *Atenção: Saldo da Carteira ${botLabel} Baixo!*\n\n` +
      `Seu saldo atual é de *R$ ${formatBRL(balance)}*.\n\n` +
      `Faça uma recarga Pix no painel para o *${botLabel}* não pausar os atendimentos automáticos! 💳`;

    const sent = await sendWhatsAppText(instanceName, targetNumber, alertText);
    if (sent.ok) {
      await pool.query('UPDATE resellers SET low_wallet_alerted_at = NOW() WHERE id = $1', [resellerId]);
      console.log(`💳 [ALERTA CARTEIRA BAIXA] Enviado para ${targetNumber} (saldo: R$ ${formatBRL(balance)})`);
    }
  } catch (err) {
    console.error('❌ [ERRO ALERTA CARTEIRA]:', err.message);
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
  checkAndAlertLowWallet(resellerId).catch(() => {});
}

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

  const adInfo = detectMetaAdContext(messageContainer, dataObj);
  if (adInfo.isMetaAd) {
    return 'Olá, vim pelo anúncio e tenho interesse em saber mais.';
  }

  return '';
}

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

const natvCatalogCache = new Map();

function normalizeCatalogText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function ensureNatvCatalogLoaded(host, username, password) {
  const effectiveHost = process.env.XTREAM_HOST || host || '';
  const effectiveUser = process.env.XTREAM_USER || process.env.NATV_CATALOG_USER || username || '';
  const effectivePass = process.env.XTREAM_PASS || process.env.NATV_CATALOG_PASS || password || '';

  if (!effectiveHost || !effectiveUser || !effectivePass) {
    return { ok: false, error: 'Credenciais de consulta ao catálogo não configuradas.' };
  }

  const cleanHost = String(effectiveHost)
    .replace(/^https?:\/\//i, '')
    .replace(/^xc:\/\//i, '')
    .replace(/\/.*$/, '')
    .trim();

  const cacheKey = `${cleanHost}`;
  let catalog = natvCatalogCache.get(cacheKey);

  if (!catalog || Date.now() - catalog.ts > 2 * 60 * 60 * 1000) {
    const fetchList = async (action) => {
      const url = `http://${cleanHost}/player_api.php?username=${encodeURIComponent(effectiveUser)}&password=${encodeURIComponent(effectivePass)}&action=${action}`;
      const r = await fetchWithTimeout(url, { method: 'GET' }, 15000).catch(() => null);
      if (!r || !r.ok) return [];
      const data = await r.json().catch(() => []);
      return Array.isArray(data) ? data : [];
    };

    const [live, vod, series] = await Promise.all([
      fetchList('get_live_streams'),
      fetchList('get_vod_streams'),
      fetchList('get_series'),
    ]);

    catalog = {
      ts: Date.now(),
      live: live.map((i) => ({ name: i.name || '', norm: normalizeCatalogText(i.name), kind: 'Canal ao Vivo' })),
      vod: vod.map((i) => ({ name: i.name || '', norm: normalizeCatalogText(i.name), kind: 'Filme' })),
      series: series.map((i) => ({ name: i.name || '', norm: normalizeCatalogText(i.name), kind: 'Série' })),
    };

    if (live.length || vod.length || series.length) {
      natvCatalogCache.set(cacheKey, catalog);
      console.log(`📚 [CATÁLOGO NATV CACHE] Atualizado (${cleanHost}): ${live.length} canais, ${vod.length} filmes, ${series.length} séries.`);
    }
  }

  return { ok: true, catalog: natvCatalogCache.get(cacheKey) || catalog };
}

async function searchNatvCatalog(host, username, password, query, type = 'all') {
  const loaded = await ensureNatvCatalogLoaded(host, username, password);
  if (!loaded.ok) {
    return { ok: false, error: loaded.error };
  }
  const catalog = loaded.catalog || { live: [], vod: [], series: [] };

  const normQuery = normalizeCatalogText(query);
  if (!normQuery) return { ok: false, error: 'Termo de busca vazio.' };

  const words = normQuery.split(' ').filter((w) => w.length >= 2);
  const pools =
    type === 'live'
      ? catalog.live
      : type === 'vod'
        ? catalog.vod
        : type === 'series'
          ? catalog.series
          : [...catalog.live, ...catalog.vod, ...catalog.series];

  const matches = pools
    .filter((item) => item.norm.includes(normQuery) || (words.length > 1 && words.every((w) => item.norm.includes(w))))
    .slice(0, 8)
    .map((item) => ({ nome_exato: item.name, tipo: item.kind }));

  return { ok: true, encontrados: matches.length, resultados: matches };
}

app.get('/api/novidades', auth, async (req, res) => {
  try {
    const loaded = await ensureNatvCatalogLoaded('', '', '');
    if (!loaded.ok) {
      return res.status(400).json({ error: loaded.error });
    }
    const catalog = loaded.catalog || { live: [], vod: [], series: [] };
    const liveItems = catalog.live || [];
    const vodItems = catalog.vod || [];
    const seriesItems = catalog.series || [];

    const jogos = liveItems
      .filter((i) => /\b(jogo|futebol|ufc|nba|nfl|liga|copa|brasileirao|libertadores|champions|premier|ao vivo)\b/i.test(i.norm))
      .slice(0, 20)
      .map((i) => i.name);

    const filmes = vodItems.slice(-20).reverse().map((i) => i.name);
    const series = seriesItems.slice(-20).reverse().map((i) => i.name);

    res.json({
      success: true,
      jogos,
      top10_filmes: filmes.slice(0, 10),
      top10_series: series.slice(0, 10),
      filmes,
      series,
    });
  } catch (err) {
    console.error('❌ [GET /api/novidades]:', err.message);
    res.status(500).json({ error: 'Erro ao carregar novidades do catálogo.' });
  }
});

async function createNatvTestForLead(activeReseller, lead, passedEmail = '', forceNew = false, markRecreated = false) {
  if (!getSigmaTokenForReseller(activeReseller) && !isNotifiqueReseller(activeReseller)) {
    return { ok: false, error: 'Revendedor sem Token da API Sigma configurado.' };
  }

  const trialHours = getTrialHoursForReseller(activeReseller);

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

  // BLOQUEIO: Nunca reutiliza teste antigo. Avisa que já testou.
  if (!forceNew) {
    const alreadyTested = await hasClientAlreadyTested(activeReseller, lead);
    if (alreadyTested) {
      console.log(`⛔ [BLOQUEIO JÁ TESTOU] Lead ${lead.id} (${lead.phone}) já realizou teste anteriormente.`);
      return {
        ok: false,
        already_tested: true,
        error:
          'Este cliente JÁ REALIZOU um teste grátis anteriormente. NÃO reutilize nem gere um novo teste agora. Avise o cliente com educação que ele já realizou um teste anteriormente e pergunte se deseja ativar um plano ou se teve algum problema e não conseguiu testar.',
      };
    }
  } else if (isNotifiqueReseller(activeReseller)) {
    // Ao recriar teste no Notifique, remove primeiro o cadastro antigo para não dar erro no Clouddy
    await deleteNotifiqueClient(activeReseller, lead);
  }

  try {
    let createdUser = {};

    if (isNotifiqueReseller(activeReseller)) {
      const ntTest = await createTestViaNotifique(activeReseller, lead);
      if (!ntTest.ok || !ntTest.username) {
        return {
          ok: false,
          error: ntTest.error || 'Erro ao gerar teste no Gestor Notifique. Tente novamente em instantes.',
        };
      }
      createdUser = {
        id: null,
        notifique_client_id: ntTest.clientId ? String(ntTest.clientId) : null,
        server_id: null,
        package_id: null,
        username: ntTest.username,
        password: ntTest.password || '',
        domain: getResellerHdPlayerHost(activeReseller) || ntTest.domain || process.env.XTREAM_HOST || '',
      };
    } else {
      const sigma = getSigmaClientForReseller(activeReseller);
      const ctx = await getSigmaContext(activeReseller);
      if (!ctx.defaultServerId || !ctx.trialPackage?.id) {
        return {
          ok: false,
          error: 'Nenhum servidor ou pacote de teste (is_trial: YES) ativo encontrado na conta Sigma.',
        };
      }

      const cleanPhone = String(lead.phone || '').endsWith('@lid')
        ? ''
        : String(lead.phone || '').replace(/@.*$/, '').replace(/\D/g, '');

      const basePayload = {
        server_id: ctx.trialPackage.server_id || ctx.defaultServerId,
        package_id: ctx.trialPackage.id,
        trial_hours: trialHours,
        connections: 1,
        name: String(lead.name || 'Cliente').trim().slice(0, 80),
        email: candidateEmail,
        ...(cleanPhone ? { whatsapp: cleanPhone } : {}),
        note: `Teste ${trialHours}h gerado pelo ${activeReseller.bot_name || DEFAULT_BOT_NAME}`,
      };

      let customer = null;
      try {
        const res = await sigma.createCustomer({
          ...basePayload,
          ...(cleanPhone ? { username: cleanPhone } : {}),
        });
        customer = res.data;
      } catch (err) {
        if (err instanceof SigmaApiError && err.status === 409) {
          console.warn(`⚠️ [SIGMA TESTE] Username ${cleanPhone} já existe (409). Criando com usuário automático...`);
          const res2 = await sigma.createCustomer(basePayload);
          customer = res2.data;
        } else {
          throw err;
        }
      }

      if (!customer?.username) {
        return { ok: false, error: 'Sigma API não retornou os dados do teste criado.' };
      }

      const resolvedDomain =
        getResellerHdPlayerHost(activeReseller) ||
        ctx.dnsByServer[String(customer.server_id || basePayload.server_id)] ||
        extractHostFromUrl(customer.m3u_url || customer.playlist || '') ||
        ctx.defaultDns ||
        process.env.XTREAM_HOST ||
        '';

      createdUser = {
        id: customer.id || null,
        notifique_client_id: null,
        server_id: customer.server_id || basePayload.server_id,
        package_id: customer.package_id || basePayload.package_id,
        username: customer.username,
        password: customer.password || '',
        domain: resolvedDomain,
      };
      console.log(`🧪 [SIGMA TESTE ${trialHours}H] Criado: ${createdUser.username} (#${createdUser.id || '-'}) | DNS: ${resolvedDomain || '-'}`);
    }

    lead.stage = 'TESTE';
    lead.sigma_customer_id = createdUser.id || lead.sigma_customer_id || null;
    lead.notifique_client_id = createdUser.notifique_client_id || null;
    lead.sigma_server_id = createdUser.server_id || lead.sigma_server_id || null;
    lead.sigma_package_id = createdUser.package_id || lead.sigma_package_id || null;
    lead.natv_username = createdUser.username;
    lead.natv_password = createdUser.password || null;
    lead.natv_domain = createdUser.domain || lead.natv_domain || null;
    lead.test_created_at = new Date().toISOString();
    lead.test_checkin_15m_sent = false;
    lead.test_ending_alert_sent = false;
    lead.test_ended_alert_sent = false;
    lead.thinking_after_test = false;
    lead.thinking_followup_sent = false;
    if (markRecreated) lead.test_recreated = true;

    await pool.query(
      `UPDATE leads
       SET stage = 'TESTE',
           sigma_customer_id = COALESCE($5, sigma_customer_id),
           sigma_server_id = COALESCE($6, sigma_server_id),
           sigma_package_id = COALESCE($7, sigma_package_id),
           notifique_client_id = $8,
           test_recreated = CASE WHEN $9 THEN true ELSE COALESCE(test_recreated, false) END,
           natv_username = $1,
           natv_password = $2,
           natv_domain = COALESCE($3, natv_domain),
           followup_step = 0,
           test_created_at = now(),
           test_checkin_15m_sent = false,
           test_ending_alert_sent = false,
           test_ended_alert_sent = false,
           thinking_after_test = false,
           thinking_followup_sent = false,
           thinking_marked_at = NULL
       WHERE id = $4`,
      [
        createdUser.username,
        createdUser.password || null,
        createdUser.domain || null,
        lead.id,
        createdUser.id || null,
        createdUser.server_id || null,
        createdUser.package_id || null,
        createdUser.notifique_client_id || null,
        Boolean(markRecreated),
      ]
    );

    sendMetaCapiEvent(activeReseller, 'StartTrial', {
      lead,
      eventId: `trial_${lead.id}_${createdUser.username}`,
      customData: { content_name: lead.chosen_app || `Teste Grátis ${trialHours}h` },
    }).catch(() => {});

    if (shouldDebitBot(activeReseller)) {
      await debitWallet(
        activeReseller.id,
        Number(activeReseller.cost_per_test ?? 0.30),
        'test_created',
        `Teste gerado: ${createdUser.username}`
      );
    }

    return {
      ok: true,
      customer_id: createdUser.id || null,
      usuario: createdUser.username,
      senha: createdUser.password || '',
      dominio: createdUser.domain || process.env.XTREAM_HOST || '',
    };
  } catch (err) {
    console.error('❌ [GERAR TESTE SIGMA] Erro:', err.message);
    return { ok: false, error: err.message || 'Erro interno ao gerar teste no Sigma.' };
  }
}

function formatRealTestMessage(activeReseller, lead, testData) {
  const appUpper = String(lead.chosen_app || '').trim().toUpperCase();
  const isLife = isLifeSigmaReseller(activeReseller);
  const u = testData.usuario;
  const p = testData.senha;
  const d = getResellerHdPlayerHost(activeReseller) || testData.dominio || (isLife ? 'http://bsinxx.cc' : 'http://plus.lat');
  const webUrl = isLife ? 'http://blackweb.cc' : 'http://slim.webplayer.top';

  if (appUpper.includes('ZUXO') || appUpper.includes('MEDIA STATION')) {
    return (
      `Seu teste está pronto! No *Zuxo Player*, preencha exatamente assim:\n\n` +
      `Campo 1: slim\n` +
      `Campo 2: ${u}\n` +
      `Campo 3: ${p}`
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
  if (appUpper.includes('BLACK PRO') || appUpper.includes('SINTONIA')) {
    return (
      `Seu teste está pronto! Basta abrir o *${lead.chosen_app}* e entrar com estes dados:\n\n` +
      `Usuário: ${u}\n` +
      `Senha: ${p}`
    );
  }
  if (appUpper.includes('IPTV SMARTERS') || appUpper.includes('SMARTERS')) {
    return (
      `Seu teste está pronto! No *IPTV Smarters*, preencha exatamente assim:\n\n` +
      `Campo 1: PlusTV\n` +
      `Campo 2: ${u}\n` +
      `Campo 3: ${p}\n` +
      `Campo 4: ${d}`
    );
  }
  if (appUpper.includes('XCIPTV')) {
    return (
      `Seu teste está pronto! No *XCIPTV*, preencha exatamente assim:\n\n` +
      `Campo 1: ${d}\n` +
      `Campo 2: ${u}\n` +
      `Campo 3: ${p}`
    );
  }
  if (appUpper.includes('SLIM SMART') || appUpper.includes('SLIM IBO') || appUpper.includes('SLIM XC')) {
    return (
      `Seu teste está pronto! Basta abrir o *${lead.chosen_app}* e entrar com estes dados:\n\n` +
      `Usuário: ${u}\n` +
      `Senha: ${p}`
    );
  }
  if (
    appUpper === 'PC' ||
    appUpper.includes('COMPUTADOR') ||
    appUpper.includes('NOTEBOOK') ||
    appUpper.includes('WEB') ||
    appUpper.includes('XBOX') ||
    appUpper.includes('IOS') ||
    appUpper.includes('IPHONE')
  ) {
    return (
      `Seu teste está pronto! Basta acessar pelo navegador e entrar com estes dados:\n\n` +
      `Site: ${webUrl}\n` +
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
const activeLeadLocks = new Set();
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
               AND COALESCE(instance_name, '') LIKE 'sigma_sup_%'`,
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
                 AND COALESCE(instance_name, '') NOT LIKE 'sigma_sup_%'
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

  if (processedMessages.has(msgId) || inFlightMessages.has(msgId)) return;
  inFlightMessages.add(msgId);
  let acquiredLeadLock = false;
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

    markMessageProcessed(msgId);
    if (key?.id) {
      const dbLock = await pool.query(
        `INSERT INTO processed_webhook_messages (msg_id)
         VALUES ($1)
         ON CONFLICT (msg_id) DO NOTHING
         RETURNING msg_id`,
        [String(key.id)]
      );
      if (dbLock.rows.length === 0) return;
    }

    const leadLockKey = `${instance}:${remoteJid}`;
    if (activeLeadLocks.has(leadLockKey)) {
      console.log(`⏳ [TRAVA CLIENTE] Resposta em andamento para ${remoteJid}, ignorando sobreposição.`);
      return;
    }
    activeLeadLocks.add(leadLockKey);
    acquiredLeadLock = true;
    console.log(
      `2. [MENSAGEM CAPTURADA] De: ${remoteJid}${adInfo.isMetaAd ? ` [META AD: ${adInfo.source}]` : ''} | Instância: ${instance} | Tipo: ${
        audioMsg ? 'ÁUDIO' : imageMsg ? 'IMAGEM' : 'TEXTO'
      } | Texto: ${text || '[Mídia]'}`
    );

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
          '1) Qual aplicativo está aberto na tela — TRANSCREVA O NOME EXATO palavra por palavra na ordem em que aparece, sem corrigir nem adivinhar; ' +
          '2) Se for tela de login, TRANSCREVA EXATAMENTE caractere por caractere o que está digitado nos campos de Código/Servidor, Usuário e Senha; ' +
          '3) Qualquer mensagem de erro exibida; ' +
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

    const candidatePhones = [...new Set([remoteJid, rawRemoteJid, fallbackJid].filter(Boolean))];
    const cleanPhone10 = isPhoneJid(remoteJid)
      ? remoteJid.replace(/@.*$/, '').replace(/\D/g, '').slice(-10)
      : '';

    let leadRes = await pool.query(
      `SELECT * FROM leads
       WHERE reseller_id = $1
         AND (COALESCE(instance_name, '') LIKE 'sigma_sup_%') = $5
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
      const nextPhone =
        lead.phone && String(lead.phone).endsWith('@lid') && isPhoneJid(remoteJid)
          ? remoteJid
          : lead.phone;
      const nextEmail = detectedEmail || lead.email || null;
      const alreadyTested =
        String(lead.stage || '').toUpperCase() === 'TESTE' || Boolean(lead.natv_username);
      const saidWillThinkNow = !isSupportBot && alreadyTested && isThinkingOrDeferringMessage(text);

      if (!isSupportBot && isOptOutMessage(text)) {
        await pool.query(
          `UPDATE leads
           SET needs_human = true,
               test_ending_alert_sent = true,
               test_ended_alert_sent = true,
               followup_step = 99,
               thinking_followup_sent = true
           WHERE reseller_id = $1
             AND (id = $2 OR ($3::text IS NOT NULL AND phone = $3))`,
          [activeReseller.id, lead.id, nextPhone || lead.phone || null]
        );
        lead.needs_human = true;
        console.log(`🛑 [OPT-OUT] Cliente pediu para parar (${remoteJid}). IA pausada e todos os avisos cancelados.`);
      }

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
      }
    }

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

    if (lead.needs_human) {
      console.log(`⏸️ [IA PAUSADA] Ignorando resposta automática para ${remoteJid}`);
      return;
    }

    const histRes = await pool.query(
      `SELECT sender, content FROM messages WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 12`,
      [lead.id]
    );
    const history = histRes.rows
      .reverse()
      .filter((m) => !/^\[(Logo enviado|V[ií]deo tutorial enviado|V[ií]deo DNS enviado|[ÁA]udio de remarketing enviado|[ÁA]udio explicativo enviado)/i.test(String(m.content || '').trim()))
      .map((m) => ({
        role: m.sender === 'client' ? 'user' : 'assistant',
        content: m.sender === 'human' ? `[Atendente humano enviou]: ${m.content}` : m.content,
      }));

    const tools = [
      {
        type: 'function',
        function: {
          name: 'enviar_logo_app',
          description: 'Envia a imagem do logo, o vídeo tutorial específico da TV e o áudio explicativo (voz masc/fem) para o aplicativo recomendado. Chame sempre que indicar um app ao cliente, com a marca da TV.',
          parameters: {
            type: 'object',
            properties: {
              app_name: { type: 'string', description: 'Nome exato do aplicativo recomendado.' },
              tv_brand: {
                type: 'string',
                description: 'Marca ou sistema da TV/aparelho do cliente (ex: samsung, lg, roku, android, ios, philips, aoc, tcl, panasonic, sony).',
              },
            },
            required: ['app_name', 'tv_brand'],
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
          name: 'consultar_catalogo_natv',
          description: 'Consulta o catálogo real da NATV/Xtream (canais ao vivo, filmes e séries) quando o cliente perguntar se tem ou disser que não achou algum canal, programa, filme ou série.',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Nome do canal, filme, série ou programa que o cliente procura.' },
              type: { type: 'string', enum: ['all', 'live', 'vod', 'series'], description: 'Tipo de conteúdo (use all se não tiver certeza).' },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'gerar_teste',
          description: 'Gera um teste grátis na conta Sigma/Notifique do revendedor (exige e-mail válido do cliente antes de gerar).',
          parameters: {
            type: 'object',
            properties: {
              email: {
                type: 'string',
                description: 'E-mail válido informado pelo cliente (obrigatório para liberar o teste).',
              },
              app_name: {
                type: 'string',
                description: 'Nome do aplicativo ou aparelho que o cliente está usando.',
              },
            },
            required: ['email'],
          },
        },
      },
            {
        type: 'function',
        function: {
          name: 'recriar_teste_notifique',
          description: 'Deleta o cadastro antigo do cliente no Notifique e cria um teste totalmente novo. Use SOMENTE quando o cliente já testou antes e disse explicitamente que NÃO conseguiu testar.',
          parameters: {
            type: 'object',
            properties: {
              email: {
                type: 'string',
                description: 'E-mail válido do cliente.',
              },
              app_name: {
                type: 'string',
                description: 'Nome do aplicativo que o cliente está usando (ex: CLOUDDY, ZUXO PLAYER, SLIM SMART).',
              },
            },
            required: [],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'consultar_status_natv',
          description: 'Consulta no painel Sigma ou Notifique se o usuário do cliente está ATIVO, INATIVO ou VENCIDO, vencimento, senha, DNS e telas.',
          parameters: {
            type: 'object',
            properties: { username: { type: 'string', description: 'Nome de usuário exato do cliente.' } },
            required: ['username'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'ressincronizar_cliente',
          description: 'Ressincroniza o cliente no servidor de provisionamento quando o plano está ativo mas o sinal travou ou não carrega.',
          parameters: {
            type: 'object',
            properties: { username: { type: 'string', description: 'Nome de usuário do cliente.' } },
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
          description: 'Marca que o cliente (após fazer o teste) respondeu que vai pensar ou responder depois.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'configurar_clouddy',
          description: 'Cria automaticamente o teste se necessário, cria o e-mail/conta no Clouddy, valida o cadastro e injeta a lista M3U/Xtream do cliente.',
          parameters: {
            type: 'object',
            properties: {
              client_email: {
                type: 'string',
                description: 'E-mail de contato do cliente.',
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
          description: 'Registra o endereço MAC do aplicativo enviado pelo cliente e alerta o revendedor no WhatsApp de suporte.',
          parameters: {
            type: 'object',
            properties: {
              mac_address: {
                type: 'string',
                description: 'Endereço MAC exibido na tela do aplicativo.',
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
          description: 'Uso EXCLUSIVO para erros definitivos que o bot não consegue resolver sozinho.',
          parameters: { type: 'object', properties: {} },
        },
      },
    ];

    const effectiveDomain =
      getResellerHdPlayerHost(activeReseller) || lead.natv_domain || process.env.XTREAM_HOST || 'Não informado';

    const leadContextNote =
      `[DADOS ATUAIS DO LEAD PARA CONFERÊNCIA]\n` +
      `- Painel ativo da revenda: ${isLifeSigmaReseller(activeReseller) ? 'LIFE' : 'SLIM'}\n` +
      `- Estágio: ${lead.stage || 'NOVO'}\n` +
      `- E-mail do lead: ${isValidEmail(lead.email) ? lead.email : 'Não informado (OBRIGATÓRIO pedir antes de gerar teste)'}\n` +
      `- App escolhido: ${lead.chosen_app || 'Ainda não escolhido'}\n` +
      `- Usuário gerado: ${lead.natv_username || 'Nenhum'}\n` +
      `- Senha gerada: ${lead.natv_password || 'Nenhuma'}\n` +
      `- Domínio do servidor: ${effectiveDomain}\n` +
      `- MAC salvo: ${lead.hd_player_mac || 'Ainda não informado'}\n` +
      `- Código Watch Hub da revenda: ${activeReseller.watch_hub_code || 'Não configurado'}`;

    const messagesPayload = [
      {
        role: 'system',
        content: `${isSupportBot ? buildSupportPrompt(activeReseller) : buildSalesPrompt(activeReseller)}\n\n${leadContextNote}`,
      },
      ...history,
    ];

    const apiKey = (process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY || '').trim();

    let aiRes = await callGeminiWithFallback(apiKey, messagesPayload, tools);
    if (!aiRes.ok) {
      await new Promise((r) => setTimeout(r, 2500));
      aiRes = await callGeminiWithFallback(apiKey, messagesPayload, tools);
    }
    let aiData = aiRes.data;
    if (!aiRes.ok) {
      const emergencyReply = isSupportBot
        ? 'Oi! Recebi sua mensagem 😊 Só um instante que já estou verificando o seu atendimento por aqui. Pode me informar seu usuário para agilizar?'
        : !lead.natv_username
          ? `Olá! Seja muito bem-vindo! 😊 Posso liberar um teste grátis de ${getTrialLabelForReseller(activeReseller)} pra você conhecer nossos canais, filmes e séries. Qual é a marca da sua TV ou aparelho?`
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
    const appsSentThisTurn = new Set();
    const detectedTvBrand = detectLeadTvBrand(previewMsg, history);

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
          // Sem a marca informada pelo modelo, usa a TV que o cliente citou na conversa.
          const tvBrand = String(args.tv_brand || '').trim() || detectedTvBrand;
          const tvSlug = normalizeTvSlug(tvBrand);
          const allResellerApps = getResellerApps(activeReseller, true);
          const brandApps = tvSlug && Array.isArray(allResellerApps[tvSlug]) ? allResellerApps[tvSlug] : [];
          const flatApps = Object.values(allResellerApps).flat();
          const customMatch =
            brandApps.find((a) => a.name.toUpperCase() === appName.toUpperCase()) ||
            flatApps.find((a) => a.name.toUpperCase() === appName.toUpperCase());

          lead.chosen_app = appName;
          sentLogoApp = appName;
          await pool.query('UPDATE leads SET chosen_app = $1 WHERE id = $2', [appName, lead.id]);

          let maxplayerNote = '';
          if (
            appName.toUpperCase().replace(/\s+/g, '').includes('MAXPLAYER') &&
            lead.natv_username &&
            lead.natv_password
          ) {
            if (activeReseller.maxplayer_token) {
              const mpSync = await syncUserToMaxPlayer(activeReseller, lead, {
                username: lead.natv_username,
                password: lead.natv_password,
                domain: getResellerHdPlayerHost(activeReseller) || lead.natv_domain || process.env.XTREAM_HOST || '',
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

          const media = await sendAppTutorialMedia({
            instance,
            remoteJid,
            fallbackJid,
            lead,
            reseller: activeReseller,
            appName,
            tvBrand,
            customMatch,
            withAudio: true,
          });
          appsSentThisTurn.add(appName.toUpperCase());

          const sentItems = [
            media.logoSent ? `Logo do ${appName}` : '',
            media.videoSent ? `vídeo tutorial (${media.videoFile})` : '',
            media.audioSent ? `áudio explicativo (${media.audioFile})` : '',
          ].filter(Boolean);

          if (sentItems.length > 0) {
            toolResult = `${sentItems.join(', ')} enviado(s) com sucesso.${maxplayerNote} Agora responda ao cliente em texto curto pedindo para instalar o ${appName} na loja da TV e mandar foto da tela inicial quando abrir.`;
          } else {
            toolResult = `App ${appName} registrado (sem imagem de logo, vídeo ou áudio ainda cadastrado).${maxplayerNote} Agora responda ao cliente em texto curto orientando a instalar o ${appName} e avisar quando abrir.`;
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

        if (fnName === 'consultar_catalogo_natv') {
          const host = getResellerHdPlayerHost(activeReseller) || lead.natv_domain || process.env.XTREAM_HOST;
          const result = await searchNatvCatalog(
            host,
            lead.natv_username,
            lead.natv_password,
            args.query,
            args.type || 'all'
          );
          if (!result.ok) {
            toolResult = JSON.stringify({
              ok: false,
              erro: result.error,
              instrucao: 'Informe com educação que pode liberar um teste grátis para ele conferir direto na tela e pergunte a marca da TV.',
            });
          } else if (result.encontrados > 0) {
            toolResult = JSON.stringify({
              ok: true,
              resultados: result.resultados,
              instrucao: 'Confirme ao cliente que TEMOS sim no catálogo, informe o nome exato como está cadastrado (e se é Canal ao Vivo, Filme ou Série) para ele pesquisar na lupa do app — e se ele ainda não testou, já puxe para liberar o teste grátis.',
            });
          } else {
            toolResult = JSON.stringify({
              ok: true,
              resultados: [],
              instrucao: 'Não foi encontrado com esse nome exato. Diga com educação que não encontrou por esse título, sugira tentar buscar por uma palavra-chave mais curta ou pergunte se tem outro nome/ano.',
            });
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
          toolResult = 'Registrado com sucesso. Responda de forma educada e sem pressão.';
        }

        if (fnName === 'consultar_status_natv') {
          const busca = String(args.username || lead.natv_username || '').trim();
          const hasSigma = Boolean(getSigmaTokenForReseller(activeReseller));
          const hasNotifique = isNotifiqueReseller(activeReseller);

          if (!hasSigma && !hasNotifique) {
            toolResult = 'Erro: revendedor sem Token Sigma nem Chave Notifique configurada.';
          } else if (hasNotifique && !hasSigma) {
            try {
              const ntToken = activeReseller.gestor_token.trim();
              let found = busca ? await findNotifiqueClientByUsername(ntToken, busca) : null;
              if (!found) {
                const whats = getCleanBrazilWhats(lead.phone || busca);
                if (whats) found = await findNotifiqueClientByWhats(ntToken, whats);
              }
              if (!found?.raw) {
                toolResult = JSON.stringify({
                  encontrado: false,
                  mensagem: 'Usuário não encontrado no Gestor Notifique. Confirme o login ou WhatsApp cadastrado.',
                });
              } else {
                const c = found.raw;
                const username = String(c.login || c.usuario || c.username || busca || '').trim();
                const password = String(c.senha || c.password || '').trim() || null;
                const rawDom = String(c.dominio || c.dns || c.host || c.url || '').trim();
                const domain = getResellerHdPlayerHost(activeReseller) || extractHostFromUrl(rawDom) || lead.natv_domain || process.env.XTREAM_HOST || null;
                const rawExp = c.vencimento || c.data_vencimento || c.expires_at || c.exp_date || '';
                const expMs = parseNotifiqueDateMs(rawExp);
                const rawStatus = String(c.status || c.situacao || '').trim().toUpperCase();
                const expired =
                  rawStatus.includes('VENC') ||
                  rawStatus === 'EXPIRED' ||
                  (!Number.isNaN(expMs) && expMs < Date.now());
                const expFormatted = !Number.isNaN(expMs)
                  ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }).format(new Date(expMs))
                  : rawExp || 'Não informado';
                const maxTelas = Number(c.telas || c.conexoes || c.connections || 1) || 1;

                if (username) {
                  lead.natv_username = username;
                  lead.natv_password = password || lead.natv_password;
                  lead.natv_domain = domain || lead.natv_domain;
                  await pool.query(
                    `UPDATE leads
                     SET natv_username = $1,
                         natv_password = COALESCE($2, natv_password),
                         natv_domain = COALESCE($3, natv_domain)
                     WHERE id = $4`,
                    [username, password, domain, lead.id]
                  );
                }

                toolResult = JSON.stringify({
                  encontrado: true,
                  origem: 'notifique',
                  customer_id: String(found.id),
                  usuario: username || 'Não informado',
                  senha: password,
                  dominio: domain,
                  status: expired ? 'VENCIDO' : rawStatus || 'ATIVO',
                  vencimento: expFormatted,
                  max_telas: maxTelas,
                  servidor: c.servidor || c.nome_servidor || null,
                  pacote: c.plano || c.pacote || null,
                });
              }
            } catch (err) {
              toolResult = JSON.stringify({ encontrado: false, erro: err.message || 'Erro ao consultar Notifique.' });
            }
          } else if (!busca) {
            toolResult = JSON.stringify({ encontrado: false, mensagem: 'Peça o nome de usuário ao cliente para consultar.' });
          } else {
            try {
              const sigma = getSigmaClientForReseller(activeReseller);
              let found = await sigma.findCustomerByUsername(busca);
              if (!found && busca.length >= 3) {
                const partial = await sigma.listCustomers({ username: busca, per_page: 10 });
                found = Array.isArray(partial.data) ? partial.data[0] : null;
              }
              if (!found) {
                toolResult = JSON.stringify({ encontrado: false, mensagem: 'Usuário não encontrado no painel Sigma.' });
              } else {
                const domain = getResellerHdPlayerHost(activeReseller) || extractHostFromUrl(found.m3u_url || found.playlist || '') || lead.natv_domain || process.env.XTREAM_HOST || null;
                lead.sigma_customer_id = found.id;
                lead.sigma_server_id = found.server_id || lead.sigma_server_id;
                lead.natv_username = found.username;
                lead.natv_password = found.password || lead.natv_password;
                lead.natv_domain = domain || lead.natv_domain;

                await pool.query(
                  `UPDATE leads
                   SET sigma_customer_id = $1,
                       sigma_server_id = COALESCE($2, sigma_server_id),
                       natv_username = $3,
                       natv_password = COALESCE($4, natv_password),
                       natv_domain = COALESCE($5, natv_domain)
                   WHERE id = $6`,
                  [found.id, found.server_id || null, found.username, found.password || null, domain, lead.id]
                );

                const expMs = found.expires_at ? Date.parse(found.expires_at) : NaN;
                const expired = String(found.status || '').toUpperCase() === 'EXPIRED' || (!Number.isNaN(expMs) && expMs < Date.now());
                const expFormatted = !Number.isNaN(expMs)
                  ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }).format(new Date(expMs))
                  : 'Não informado';

                toolResult = JSON.stringify({
                  encontrado: true,
                  origem: 'sigma',
                  customer_id: found.id,
                  usuario: found.username,
                  senha: found.password || null,
                  dominio: domain,
                  status: expired ? 'VENCIDO' : String(found.status || 'ACTIVE').toUpperCase(),
                  eh_teste: found.is_trial === 'YES',
                  vencimento: expFormatted,
                  max_telas: Number(found.connections || 1),
                  servidor: found.server || null,
                  pacote: found.package || null,
                });
              }
            } catch (err) {
              toolResult = JSON.stringify({ encontrado: false, erro: err.message || 'Erro ao consultar Sigma.' });
            }
          }
        }

        if (fnName === 'ressincronizar_cliente') {
          const busca = String(args.username || lead.natv_username || '').trim();
          const hasSigma = Boolean(getSigmaTokenForReseller(activeReseller));
          const hasNotifique = isNotifiqueReseller(activeReseller);
          try {
            if (hasNotifique && !hasSigma) {
              const ntToken = activeReseller.gestor_token.trim();
              let found = busca ? await findNotifiqueClientByUsername(ntToken, busca) : null;
              if (!found) {
                const whats = getCleanBrazilWhats(lead.phone || busca);
                if (whats) found = await findNotifiqueClientByWhats(ntToken, whats);
              }
              if (!found?.id) {
                toolResult = JSON.stringify({ ok: false, erro: 'Cliente não localizado no Notifique para sincronizar.' });
              } else {
                const syncRes = await fetch(
                  `${NOTIFIQUE_API_BASE}/clientes/${encodeURIComponent(found.id)}/sincronizar`,
                  { method: 'POST', headers: { Authorization: `Bearer ${ntToken}`, 'Content-Type': 'application/json' } }
                );
                if (syncRes.ok) {
                  toolResult = JSON.stringify({ ok: true, mensagem: 'Cliente sincronizado com sucesso via Notifique! Peça ao cliente para fechar e abrir o aplicativo novamente.' });
                } else {
                  toolResult = JSON.stringify({ ok: false, erro: `Notifique retornou status ${syncRes.status} ao sincronizar.` });
                }
              }
            } else if (!hasSigma) {
              toolResult = JSON.stringify({ ok: false, erro: 'Token Sigma não configurado.' });
            } else {
              const sigma = getSigmaClientForReseller(activeReseller);
              let customerId = lead.sigma_customer_id || null;
              if (!customerId && busca) {
                const found = await sigma.findCustomerByUsername(busca);
                customerId = found?.id || null;
              }
              if (!customerId) {
                toolResult = JSON.stringify({ ok: false, erro: 'Cliente não localizado no Sigma para ressincronizar.' });
              } else {
                await sigma.resyncCustomer(customerId);
                toolResult = JSON.stringify({ ok: true, mensagem: 'Cliente ressincronizado com sucesso no servidor Sigma! Peça ao cliente para fechar e abrir o aplicativo novamente.' });
              }
            }
          } catch (err) {
            toolResult = JSON.stringify({ ok: false, erro: err.message || 'Falha ao ressincronizar cliente.' });
          }
        }

                if (fnName === 'gerar_teste') {
          const passedApp = String(args.app_name || '').trim();
          const passedEmail = String(args.email || '').trim().toLowerCase();
          if (passedApp && passedApp.toUpperCase() !== String(lead.chosen_app || '').toUpperCase()) {
            lead.chosen_app = passedApp;
            await pool.query('UPDATE leads SET chosen_app = $1 WHERE id = $2', [passedApp, lead.id]);
          }
          const created = await createNatvTestForLead(activeReseller, lead, passedEmail, false);
          if (created.ok) {
            toolResult = JSON.stringify({
              email_cliente: lead.email,
              app_escolhido: lead.chosen_app || '',
              codigo_watch_hub: activeReseller.watch_hub_code || '',
              usuario: created.usuario,
              senha: created.senha,
              dominio: created.dominio,
            });
          } else if (created.already_tested) {
            toolResult = JSON.stringify({
              ok: false,
              already_tested: true,
              instrucao: created.error,
            });
          } else {
            toolResult = created.error || 'Erro ao gerar teste.';
          }
        }

        if (fnName === 'recriar_teste_notifique') {
          const passedApp = String(args.app_name || lead.chosen_app || '').trim();
          const passedEmail = String(args.email || lead.email || '').trim().toLowerCase();

          if (lead.test_recreated) {
            toolResult = JSON.stringify({
              ok: false,
              limite_atingido: true,
              instrucao:
                'Este cliente já teve o teste deletado e recriado anteriormente. Não gere outro teste; conduza para ativação de plano ou suporte humano se necessário.',
            });
          } else if (!isValidEmail(passedEmail)) {
            toolResult = 'Erro: peça primeiro um e-mail válido ao cliente antes de recriar o teste.';
          } else {
            if (passedApp && passedApp.toUpperCase() !== String(lead.chosen_app || '').toUpperCase()) {
              lead.chosen_app = passedApp;
              await pool.query('UPDATE leads SET chosen_app = $1 WHERE id = $2', [passedApp, lead.id]);
            }

            // Deleta o antigo no Notifique (forceNew = true) e cria um teste novo
            const recreated = await createNatvTestForLead(activeReseller, lead, passedEmail, true, true);
            if (!recreated.ok) {
              toolResult = recreated.error || 'Erro ao recriar teste no Notifique.';
            } else {
              lead._justRecreatedTest = true;
              const isClouddy = String(lead.chosen_app || passedApp || '').toUpperCase().includes('CLOUDDY');

              if (isClouddy) {
                const waitClouddyMsg =
                  'Perfeito! Já apaguei o teste anterior e estou criando um acesso *Clouddy* totalmente novo pra você agora. Demora uns minutinhos, assim que finalizar eu te mando os dados por aqui! 📺⏳';
                await sendWhatsAppWithFallback(instance, remoteJid, fallbackJid, waitClouddyMsg, key);
                await pool.query(
                  `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
                  [lead.id, waitClouddyMsg]
                ).catch(() => {});

                const host = getResellerHdPlayerHost(activeReseller) || recreated.dominio || lead.natv_domain;
                const clouddyRes = await addPlaylistToClouddy({
                  email: passedEmail,
                  playlistName: activeReseller.bot_name || 'TV Online',
                  m3uUrl: host,
                  xtreamUser: recreated.usuario,
                  xtreamPass: recreated.senha,
                });

                if (clouddyRes.ok) {
                  toolResult = JSON.stringify({
                    ok: true,
                    recriado: true,
                    clouddy_email: clouddyRes.clouddyEmail || clouddyRes.email,
                    clouddy_password: clouddyRes.clouddyPassword || clouddyRes.password,
                    instrucao:
                      'Novo teste criado e configurado no Clouddy! Envie este clouddy_email e clouddy_password sem asteriscos e inclua o aviso da licença anual de R$ 22,00 do Clouddy.',
                  });
                } else {
                  toolResult = JSON.stringify({
                    ok: false,
                    erro: clouddyRes.error || 'Falha na automação do Clouddy após recriar o teste.',
                    instrucao: 'A configuração automática do Clouddy falhou. Chame chamar_humano para o suporte finalizar.',
                  });
                }
              } else {
                toolResult = JSON.stringify({
                  ok: true,
                  recriado: true,
                  email_cliente: lead.email,
                  app_escolhido: lead.chosen_app || '',
                  codigo_watch_hub: activeReseller.watch_hub_code || '',
                  usuario: recreated.usuario,
                  senha: recreated.senha,
                  dominio: recreated.dominio,
                  instrucao: 'Novo teste criado após excluir o antigo! Entregue os novos dados de acesso no formato do aplicativo escolhido.',
                });
              }
            }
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

          // BLOQUEIO: Se já testou antes e não acabou de passar por recriar_teste_notifique, NUNCA reutiliza no Clouddy
          const alreadyTested = !lead._justRecreatedTest && (await hasClientAlreadyTested(activeReseller, lead));
          if (alreadyTested) {
            toolResult = JSON.stringify({
              ok: false,
              already_tested: true,
              instrucao:
                'Este cliente JÁ REALIZOU um teste anteriormente. NÃO reutilize o teste antigo no Clouddy (isso gera erro). Avise o cliente com educação que ele já realizou um teste grátis antes e pergunte se deseja ativar um plano ou se teve algum problema e não conseguiu testar.',
            });
          } else {
            if (!lead._justRecreatedTest) {
              if (!isValidEmail(contactEmail)) {
                toolResult = 'Erro: peça primeiro um e-mail válido ao cliente para liberar o teste antes de configurar o Clouddy.';
              } else {
                const autoTest = await createNatvTestForLead(activeReseller, lead, contactEmail, false);
                if (!autoTest.ok) {
                  toolResult = autoTest.already_tested
                    ? JSON.stringify({ ok: false, already_tested: true, instrucao: autoTest.error })
                    : autoTest.error || 'Erro ao gerar teste antes de configurar o Clouddy.';
                } else {
                  lead.natv_username = autoTest.usuario;
                  lead.natv_password = autoTest.senha;
                  lead.natv_domain = autoTest.dominio || lead.natv_domain;
                }
              }
            }

            if (lead.natv_username && lead.natv_password && toolResult === 'ok') {
              const waitClouddyMsg =
                'Perfeito! O acesso do *Clouddy* demora uns minutinhos para ficar pronto, já estou criando e configurando a sua lista agora. Assim que finalizar eu te mando os dados por aqui! 📺⏳';
              await sendWhatsAppWithFallback(instance, remoteJid, fallbackJid, waitClouddyMsg, key);
              await pool.query(
                `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
                [lead.id, waitClouddyMsg]
              ).catch(() => {});

              const host = getResellerHdPlayerHost(activeReseller) || lead.natv_domain;
              console.log(`☁️ [CLOUDDY] Iniciando | Painel: ${isLifeSigmaReseller(activeReseller) ? 'LIFE' : 'SLIM'} | Host: ${host} | User: ${lead.natv_username}`);
              const clouddyRes = await addPlaylistToClouddy({
                email: contactEmail,
                playlistName: activeReseller.bot_name || 'TV Online',
                m3uUrl: host,
                xtreamUser: lead.natv_username,
                xtreamPass: lead.natv_password,
              });
              if (!clouddyRes.ok) {
                console.error(`❌ [CLOUDDY FALHOU] User: ${lead.natv_username} | Host: ${host} | Erro:`, clouddyRes.error);
              }

              if (clouddyRes.ok) {
                toolResult = JSON.stringify({
                  ok: true,
                  clouddy_email: clouddyRes.clouddyEmail || clouddyRes.email,
                  clouddy_password: clouddyRes.clouddyPassword || clouddyRes.password,
                  instrucao: 'Envie exatamente este clouddy_email e clouddy_password para o cliente digitar no app Clouddy da TV e entrar, SEM colocar asteriscos em volta do e-mail ou senha. Inclua obrigatoriamente o aviso de que o aplicativo Clouddy tem um custo adicional anual de R$ 22,00 para ativar a licença do app. NÃO chame chamar_humano.',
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
        }

        if (fnName === 'registrar_mac_hdplayer') {
          const mac = String(args.mac_address || '').trim().toUpperCase();
          if (!mac) {
            toolResult = 'Erro: MAC não informado.';
          } else {
            lead.hd_player_mac = mac;
            await pool.query(
              `UPDATE leads SET hd_player_mac = $1, chosen_app = COALESCE(NULLIF(chosen_app, ''), 'HD PLAYER') WHERE id = $2`,
              [mac, lead.id]
            );

            if (activeReseller.support_whatsapp) {
              const digits = String(activeReseller.support_whatsapp).replace(/\D/g, '');
              const supportNumber = digits.length <= 11 ? `55${digits}` : digits;
              const clientPhone = String(lead.phone || '').replace(/@.*$/, '');
              const macAlert =
                `📺 *MAC Capturado!*\n\n` +
                `Cliente: ${lead.name || 'Sem nome'}\n` +
                `WhatsApp: ${clientPhone}\n` +
                `E-mail: ${lead.email || 'Não informado'}\n` +
                `Usuário: ${lead.natv_username || 'Ainda não gerado'}\n` +
                `MAC: ${mac}`;

              await sendWhatsAppText(instance, supportNumber, macAlert);
            }
            toolResult = JSON.stringify({ mac_salvo: mac });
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
            const botLabel = activeReseller.bot_name || DEFAULT_BOT_NAME;
            const originLabel = isSupportBot ? `${botLabel} Suporte` : `${botLabel} Vendas`;
            const alertMsg = isSupportBot
              ? `🚨 *Atendimento Humano Solicitado (${originLabel})*\n\nCliente: ${lead.name || 'Sem nome'}\nNúmero: ${clientPhone}\nÚltima msg: ${previewMsg}\n\nA IA foi pausada nessa conversa para você assumir.`
              : `🚨 *Ajuda Humana Solicitada (${originLabel})*\n\nCliente: ${lead.name || 'Sem nome'}\nNúmero: ${clientPhone}\nÚltima msg: ${previewMsg}\n\nO ${botLabel} Vendas continua ativo na conversa após sua ajuda.`;
            await sendWhatsAppText(instance, supportNumber, alertMsg);
          }
          toolResult = isSupportBot
            ? 'Atendimento transferido para humano e IA pausada no Suporte.'
            : 'Suporte humano notificado no WhatsApp para ajudar, mas você (Sérgio Vendas) continua atendendo normalmente na conversa.';
        }

        messagesPayload.push({ role: 'tool', tool_call_id: toolCall.id, content: toolResult });
      }

      aiRes = await callGeminiWithFallback(apiKey, messagesPayload, tools, aiRes.model);
      aiData = aiRes.data;
      msg = aiData.choices?.[0]?.message;
    }

    let replyText = msg?.content?.trim();

    if (replyText) {
      replyText = replyText
        .replace(/\[(Logo enviado|V[ií]deo tutorial enviado|V[ií]deo DNS enviado|[ÁA]udio de remarketing enviado|[ÁA]udio explicativo enviado)[^\]]*\]\s*/gi, '')
        .trim();
    }

    if (!replyText && sentLogoApp) {
      replyText = `Te enviei o ícone do ${sentLogoApp} acima 👆 Pode procurar ele na loja da sua TV, instalar e me mandar uma foto da tela inicial dele?`;
    }

    if (!replyText) {
      replyText = isSupportBot
        ? 'Oi! Recebi sua mensagem 😊 Pode me informar o seu usuário ou o que está acontecendo na tela pra eu te ajudar agora?'
        : !lead.natv_username
          ? `Olá! Seja muito bem-vindo! 😊 Posso liberar um teste grátis de ${getTrialLabelForReseller(activeReseller)} pra você conhecer nossos canais, filmes e séries. Qual é a marca da sua TV ou aparelho?`
          : 'Oi! Recebi sua mensagem por aqui 😊 Me diz como posso te ajudar agora!';
    }

    // Garantia do vídeo do Zuxo Player (e do Media Station X quando o cliente não acha o Zuxo):
    // não depende de o modelo lembrar de chamar a ferramenta.
    if (!isSupportBot && !isLifeSigmaReseller(activeReseller) && !lead.natv_username) {
      try {
        const tvBrand = detectedTvBrand;
        const tvSlug = normalizeTvSlug(tvBrand);
        const notFound = isZuxoNotFoundMessage(previewMsg);
        const mentionsZuxo = /\bzuxo\b/i.test(replyText);
        const mentionsMsx = /media\s*station\s*x|\bmx\s*station\b|msx-view\.com/i.test(replyText);
        const wanted = [];
        // No Roku o Media Station X não existe na loja: segue o fluxo próprio (Watch Hub / Clouddy).
        if ((notFound || mentionsMsx) && tvSlug !== 'roku') wanted.push('MEDIA STATION X');
        else if (mentionsZuxo && !notFound) wanted.push('ZUXO PLAYER');

        if (wanted.length) {
          const allResellerApps = getResellerApps(activeReseller, true);
          const flatApps = Object.values(allResellerApps).flat();
          const brandApps = tvSlug && Array.isArray(allResellerApps[tvSlug]) ? allResellerApps[tvSlug] : [];
          const recentRes = await pool.query(
            `SELECT content FROM messages
             WHERE lead_id = $1 AND sender = 'jose_ai' AND content LIKE '[Vídeo tutorial enviado:%'
             ORDER BY created_at DESC LIMIT 20`,
            [lead.id]
          );
          // Não repete um vídeo já enviado nesta conversa.
          const recentVideos = new Set(
            recentRes.rows
              .map((r) => /^\[Vídeo tutorial enviado:\s*(.+?)\]$/.exec(String(r.content || '')))
              .filter(Boolean)
              .map((m) => m[1])
          );

          for (const appName of wanted) {
            if (appsSentThisTurn.has(appName)) continue;
            const customMatch =
              brandApps.find((a) => a.name.toUpperCase() === appName) ||
              flatApps.find((a) => a.name.toUpperCase() === appName);
            const videoFile = resolveAppVideoFile(tvBrand, appName, customMatch);
            if (!videoFile) {
              console.warn(`⚠️ [VÍDEO ${appName}] Nenhum vídeo na pasta /videos para a TV "${tvBrand || 'não informada'}".`);
              continue;
            }
            if (recentVideos.has(videoFile)) continue;
            await sendAppTutorialMedia({
              instance,
              remoteJid,
              fallbackJid,
              lead,
              reseller: activeReseller,
              appName,
              tvBrand,
              customMatch,
              withAudio: false,
            });
          }
        }
      } catch (err) {
        console.error('❌ [GARANTIA VÍDEO ZUXO/MSX]:', err.message);
      }
    }

    if (replyText && !isSupportBot) {
      const looksLikeFakeCreds =
        /teste0*1|123456\b/i.test(replyText) ||
        (!lead.natv_username && /usu[aá]rio\s*:/i.test(replyText) && /senha\s*:/i.test(replyText));

      if (looksLikeFakeCreds) {
        if (!isValidEmail(lead.email)) {
          replyText = `Antes de eu liberar o seu teste grátis de ${getTrialLabelForReseller(activeReseller)}, me informa por favor o seu melhor e-mail? 😊`;
        } else {
          let realData = null;
          if (lead.natv_username && lead.natv_password) {
            realData = {
              ok: true,
              usuario: lead.natv_username,
              senha: lead.natv_password,
              dominio: getResellerHdPlayerHost(activeReseller) || lead.natv_domain || process.env.XTREAM_HOST || '',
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
        if (shouldDebitBot(activeReseller)) {
          await debitWallet(activeReseller.id, Number(activeReseller.cost_per_reply ?? 0.09), 'reply', `Resposta IA: ${lead.name || lead.phone}`);
        }
        await pool.query(`INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`, [lead.id, replyText]);
        await pool.query('UPDATE leads SET last_message = $1, last_interaction = now() WHERE id = $2', [replyText, lead.id]);
      } else {
        processedMessages.delete(msgId);
      }
    }
  } finally {
    inFlightMessages.delete(msgId);
    if (acquiredLeadLock) activeLeadLocks.delete(`${instance}:${remoteJid}`);
  }
}
// ============================================================================
// DECODIFICADOR PROTOBUF NATIVO PARA messages.edited (PeerDataOperation / PlaceholderResend)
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

    const ts = Number(decoded.messageTimestamp || 0);
    if (ts > 0 && nowSec - ts > 1800) continue;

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

      const resentMsgs = extractPlaceholderResendMessages(item);
      if (resentMsgs.length > 0) {
        for (const msgObj of resentMsgs) {
          await processIncomingEvolutionMessage(body, msgObj, 'messages.upsert', instance);
        }
        continue;
      }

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
           WHEN COALESCE(instance_name, '') LIKE 'sigma_sup_%' THEN 'support'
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

    const startIso = startDate.toISOString();
    const endIso = endDate.toISOString();

    const [convResult, testsResult, salesResult] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS conversations
         FROM leads
         WHERE reseller_id = $1
           AND COALESCE(instance_name, '') NOT LIKE 'sigma_sup_%'
           AND created_at >= $2::timestamptz
           AND created_at < $3::timestamptz`,
        [req.user.id, startIso, endIso]
      ),
      pool.query(
        `SELECT COUNT(*) AS tests
         FROM leads
         WHERE reseller_id = $1
           AND test_created_at >= $2::timestamptz
           AND test_created_at < $3::timestamptz`,
        [req.user.id, startIso, endIso]
      ),
      pool.query(
        `SELECT
           COUNT(*)::int AS sales,
           COALESCE(SUM(CASE WHEN COALESCE(amount, 0) > 0 THEN amount ELSE 0 END), 0)::numeric(12,2) AS revenue,
           COALESCE(
             json_agg(
               json_build_object(
                 'payment_id', payment_id,
                 'amount', amount,
                 'created_at', created_at
               ) ORDER BY created_at DESC
             ) FILTER (WHERE payment_id IS NOT NULL),
             '[]'::json
           ) AS items
         FROM processed_payments
         WHERE reseller_id = $1
           AND lead_id IS NOT NULL
           AND payment_id NOT LIKE 'wallet_%'
           AND created_at >= $2::timestamptz
           AND created_at < $3::timestamptz`,
        [req.user.id, startIso, endIso]
      ),
    ]);

    const conversations = Number(convResult.rows[0]?.conversations || 0);
    const tests = Number(testsResult.rows[0]?.tests || 0);
    const sales = Number(salesResult.rows[0]?.sales || 0);
    const revenue = Number(salesResult.rows[0]?.revenue || 0);
    const conversionRate =
      conversations > 0 ? Number(((sales / conversations) * 100).toFixed(1)) : 0;

    res.json({
      period: customDate || rawPeriod,
      conversations_today: conversations,
      tests_today: tests,
      sales_today: sales,
      revenue_today: revenue,
      gross_sales: revenue,
      conversion_rate: conversionRate,
      conversations,
      tests,
      sales,
      revenue,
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
    const isSupportInstance = String(instanceName || '').startsWith('sigma_sup_');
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

app.post('/api/leads/:leadId/toggle-ai', auth, async (req, res) => {
  const { pause_ai, needs_human, ai_paused, paused: pausedFlag } = req.body || {};
  const paused = Boolean(pause_ai ?? needs_human ?? ai_paused ?? pausedFlag);
  try {
    const leadRes = await pool.query(
      'SELECT id, phone FROM leads WHERE id = $1 AND reseller_id = $2',
      [req.params.leadId, req.user.id]
    );
    const lead = leadRes.rows[0];
    if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });

    if (paused) {
      await pool.query(
        `UPDATE leads
         SET needs_human = true,
             test_ending_alert_sent = true,
             test_ended_alert_sent = true,
             followup_step = 99,
             thinking_followup_sent = true
         WHERE reseller_id = $1
           AND (id = $2 OR ($3::text IS NOT NULL AND phone = $3))`,
        [req.user.id, lead.id, lead.phone || null]
      );
    } else {
      await pool.query(
        'UPDATE leads SET needs_human = false WHERE id = $1 AND reseller_id = $2',
        [lead.id, req.user.id]
      );
    }

    res.json({ success: true, needs_human: paused, ai_paused: paused });
  } catch (err) {
    console.error('❌ [ERRO /toggle-ai]:', err.message);
    res.status(500).json({ error: 'Erro ao alterar status da IA' });
  }
});

app.post('/api/leads/:leadId/reset', auth, async (req, res) => {
  try {
    await pool.query(
      `UPDATE leads
       SET stage = 'NOVO', natv_username = NULL, natv_password = NULL, chosen_app = NULL,
           email = NULL, hd_player_mac = NULL, followup_step = 0, needs_human = false,
           thinking_after_test = false, thinking_followup_sent = false, thinking_marked_at = NULL,
           test_checkin_15m_sent = false, test_ending_alert_sent = false, test_ended_alert_sent = false
       WHERE id = $1 AND reseller_id = $2`,
      [req.params.leadId, req.user.id]
    );
    res.json({ success: true, message: 'Lead resetado com sucesso!' });
  } catch (err) {
    console.error('❌ [ERRO /reset]:', err.message);
    res.status(500).json({ error: 'Erro ao resetar lead' });
  }
});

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

app.post('/api/leads/:leadId/generate-test', auth, async (req, res) => {
  try {
    const leadRes = await pool.query('SELECT * FROM leads WHERE id = $1 AND reseller_id = $2', [req.params.leadId, req.user.id]);
    const lead = leadRes.rows[0];
    if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });

    const resRes = await pool.query('SELECT * FROM resellers WHERE id = $1', [req.user.id]);
    const reseller = resRes.rows[0];
    if (!getSigmaTokenForReseller(reseller) && !isNotifiqueReseller(reseller)) {
      return res.status(400).json({ error: 'Revendedor sem Token da API Sigma configurado.' });
    }

    const emailToUse = isValidEmail(lead.email)
      ? lead.email
      : isValidEmail(req.body?.email)
        ? String(req.body.email).trim().toLowerCase()
        : `teste.${Date.now()}@painel.com`;

    const created = await createNatvTestForLead(reseller, lead, emailToUse, true);
    if (!created.ok) {
      return res.status(400).json({ error: created.error || 'Erro ao gerar teste no Sigma.' });
    }

    res.json({
      success: true,
      customer_id: created.customer_id || null,
      usuario: created.usuario,
      senha: created.senha || '',
      dominio: created.dominio || '',
    });
  } catch (err) {
    console.error('❌ [ERRO /generate-test]:', err.message);
    res.status(500).json({ error: 'Erro interno ao criar teste' });
  }
});

app.post('/api/leads/:leadId/add-time', auth, async (req, res) => {
  const days = Math.min(Math.max(Number(req.body?.days) || Math.ceil((Number(req.body?.hours) || 24) / 24), 1), 365);
  try {
    const leadRes = await pool.query('SELECT * FROM leads WHERE id = $1 AND reseller_id = $2', [req.params.leadId, req.user.id]);
    const lead = leadRes.rows[0];
    if (!lead || (!lead.sigma_customer_id && !lead.natv_username)) {
      return res.status(400).json({ error: 'Lead ainda não possui usuário Sigma gerado.' });
    }

    const resRes = await pool.query('SELECT * FROM resellers WHERE id = $1', [req.user.id]);
    const reseller = resRes.rows[0];
    if (!getSigmaTokenForReseller(reseller)) {
      return res.status(400).json({
        error: isNotifiqueReseller(reseller)
          ? 'Dias de cortesia automático via API requer Token da Reseller API do Sigma. Para contas Notifique, ajuste o vencimento direto no painel.'
          : 'Token da API Sigma não configurado.',
      });
    }

    const sigma = getSigmaClientForReseller(reseller);
    let customerId = lead.sigma_customer_id;
    if (!customerId && lead.natv_username) {
      const found = await sigma.findCustomerByUsername(lead.natv_username);
      customerId = found?.id || null;
    }
    if (!customerId) {
      return res.status(404).json({ error: 'Usuário não encontrado no painel Sigma.' });
    }

    await sigma.addCourtesyDays(customerId, days);
    res.json({ success: true, message: `+${days} dia(s) de cortesia adicionado(s) com sucesso no Sigma!` });
  } catch (err) {
    console.error('❌ [ERRO /add-time SIGMA]:', err.message);
    const status = err instanceof SigmaApiError && [400, 401, 403, 404, 422, 429].includes(err.status) ? err.status : 500;
    res.status(status).json({ error: err.message || 'Erro ao adicionar cortesia no Sigma' });
  }
});

// ==========================================
// 8. CLIENTES SIGMA / NOTIFIQUE & TABELAS
// ==========================================
const natvClientsCache = new Map();

async function handleListSigmaClients(req, res) {
  const userId = req.user.id;
  const cached = natvClientsCache.get(userId);
  if (cached && Date.now() - cached.ts < 65000) return res.json(cached.payload);

  try {
    const r = await pool.query('SELECT * FROM resellers WHERE id = $1', [userId]);
    const reseller = r.rows[0];
    const hasSigma = Boolean(getSigmaTokenForReseller(reseller));
    const hasNotifique = isNotifiqueReseller(reseller);

    if (!hasSigma && !hasNotifique) {
      return res.status(400).json({ error: 'Token Sigma ou Chave Notifique não configurado' });
    }

    let activeClients = [];
    let source = 'sigma';

    if (hasNotifique && !hasSigma) {
      source = 'notifique';
      const ntList = await listNotifiqueClients(reseller.gestor_token);
      activeClients = ntList
        .filter((c) => {
          const st = String(c.status || c.situacao || '').trim().toUpperCase();
          const expMs = parseNotifiqueDateMs(c.vencimento || c.data_vencimento || c.expires_at);
          if (st.includes('INATIV') || st.includes('BLOQ') || st.includes('VENC') || st === 'EXPIRED') return false;
          if (!Number.isNaN(expMs) && expMs < Date.now()) return false;
          return true;
        })
        .map((c, idx) => ({
          id: String(c.id || c.id_banco || c.idBanco || idx),
          username: String(c.login || c.usuario || c.username || 'Cliente'),
          name: String(c.nome || c.name || c.login || c.usuario || 'Cliente'),
          exp_date: c.vencimento || c.data_vencimento || c.expires_at || null,
          connections: Number(c.telas || c.conexoes || c.connections || 1) || 1,
          server: c.servidor || c.nome_servidor || null,
          package: c.plano || c.pacote || null,
        }));
    } else {
      const sigma = getSigmaClientForReseller(reseller);
      const list = await sigma.listAllActiveCustomers();
      activeClients = list.map((c, idx) => ({
        id: String(c.id ?? idx),
        username: String(c.username ?? 'Cliente'),
        name: String(c.name || c.username || 'Cliente'),
        exp_date: c.expires_at ?? null,
        connections: Number(c.connections || 1),
        server: c.server || null,
        package: c.package || null,
      }));
    }

    const payload = { total_active: activeClients.length, clients: activeClients, source };
    natvClientsCache.set(userId, { ts: Date.now(), payload });
    res.json(payload);
  } catch (err) {
    const status = err instanceof SigmaApiError && [401, 402, 403, 429].includes(err.status) ? err.status : 500;
    res.status(status).json({ error: err.message || 'Erro ao consultar clientes no Sigma' });
  }
}

app.get('/api/natv/clients', auth, handleListSigmaClients);
app.get('/api/sigma/clients', auth, handleListSigmaClients);

async function initFollowupColumns() {
  try {
    await pool.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto;`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS resellers (
        id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        name TEXT,
        email TEXT UNIQUE,
        password_hash TEXT,
        natv_api_key TEXT,
        natv_credits NUMERIC(10,2) DEFAULT 0,
        wallet_balance NUMERIC(12,2) DEFAULT 0,
        watch_hub_code TEXT,
        mp_access_token TEXT,
        bot_active BOOLEAN DEFAULT TRUE,
        cost_per_reply NUMERIC(10,2) DEFAULT 0.09,
        cost_per_test NUMERIC(10,2) DEFAULT 0.30,
        cost_per_activation NUMERIC(10,2) DEFAULT 1.50,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS whatsapp_instances (
        id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        reseller_id UUID NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
        instance_name TEXT UNIQUE NOT NULL,
        status TEXT DEFAULT 'disconnected',
        qr_code_base64 TEXT,
        bot_type TEXT DEFAULT 'sales',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS leads (
        id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        reseller_id UUID NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
        phone TEXT NOT NULL,
        name TEXT,
        last_message TEXT,
        last_interaction TIMESTAMPTZ DEFAULT NOW(),
        stage TEXT DEFAULT 'NOVO',
        chosen_app TEXT,
        natv_username TEXT,
        needs_human BOOLEAN DEFAULT FALSE,
        tab TEXT DEFAULT 'vendas',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS messages (
        id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
        sender TEXT NOT NULL,
        content TEXT,
        media_url TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS wallet_transactions (
        id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        reseller_id UUID NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        category TEXT,
        amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        description TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS processed_webhook_messages (
        msg_id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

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
      ADD COLUMN IF NOT EXISTS test_checkin_15m_sent BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS test_ending_alert_sent BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS test_ended_alert_sent BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS last_client_message_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS sigma_customer_id TEXT,
      ADD COLUMN IF NOT EXISTS sigma_server_id TEXT,
      ADD COLUMN IF NOT EXISTS sigma_package_id TEXT,
      ADD COLUMN IF NOT EXISTS notifique_client_id TEXT,
      ADD COLUMN IF NOT EXISTS test_recreated BOOLEAN DEFAULT FALSE;
    `);

    await pool.query(`
      UPDATE leads l
      SET last_client_message_at = COALESCE(
        (SELECT MAX(m.created_at) FROM messages m WHERE m.lead_id = l.id AND m.sender = 'client'),
        l.created_at,
        l.last_interaction
      )
      WHERE l.last_client_message_at IS NULL;
    `);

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
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS alerts_whatsapp TEXT;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS low_wallet_alerted_at TIMESTAMPTZ;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS custom_apps JSONB;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS bot_name TEXT DEFAULT 'Sérgio';`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS sigma_server_id TEXT;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS sigma_trial_package_id TEXT;`);
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS sigma_paid_packages JSONB;`);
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
    await pool.query(`ALTER TABLE resellers ADD COLUMN IF NOT EXISTS sigma_base_url TEXT;`);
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
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'processed_payments'
            AND column_name = 'created_at'
            AND data_type = 'timestamp without time zone'
        ) THEN
          ALTER TABLE processed_payments
            ALTER COLUMN created_at TYPE TIMESTAMPTZ
            USING created_at AT TIME ZONE 'UTC';
        END IF;

        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'leads'
            AND column_name = 'test_created_at'
            AND data_type = 'timestamp without time zone'
        ) THEN
          ALTER TABLE leads
            ALTER COLUMN test_created_at TYPE TIMESTAMPTZ
            USING test_created_at AT TIME ZONE 'UTC';
        END IF;

        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'leads'
            AND column_name = 'created_at'
            AND data_type = 'timestamp without time zone'
        ) THEN
          ALTER TABLE leads
            ALTER COLUMN created_at TYPE TIMESTAMPTZ
            USING created_at AT TIME ZONE 'UTC';
        END IF;
      END $$;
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
// 9. ROBÔ DE FOLLOW-UP AUTOMÁTICO DE VENDAS + AVISOS DE TESTE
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

async function runTestEndingCallToAction() {
  if (testEndingCheckRunning) return;
  testEndingCheckRunning = true;

  try {
    const resellersRes = await pool.query(
      `SELECT * FROM resellers WHERE COALESCE(bot_active, true) = true`
    );

    for (const reseller of resellersRes.rows) {
      if (!canUseBot(reseller)) continue;

      const trialHours = getTrialHoursForReseller(reseller);
      const trialLabel = getTrialLabelForReseller(reseller);
      const endingSoonMin = trialHours * 60 - 15;
      const endingMaxMin = trialHours * 60 - 1;
      const endedMin = trialHours * 60;
      const endedMaxMin = trialHours * 60 + 30;

      const mensalEffective = getEffectivePlanPrice(reseller, 1, 1);
      const mensalNormal = getResellerPrices(reseller)[1][1];
      const precoTexto =
        reseller.promo_active && mensalEffective && mensalEffective !== mensalNormal
          ? `R$ ${formatBRL(mensalEffective)} (promoção, de R$ ${formatBRL(mensalNormal)})`
          : `R$ ${formatBRL(mensalNormal)}`;

      const checkin15Res = await pool.query(
        `SELECT * FROM leads
         WHERE reseller_id = $1
           AND UPPER(COALESCE(stage, '')) = 'TESTE'
           AND COALESCE(test_checkin_15m_sent, false) = false
           AND COALESCE(thinking_after_test, false) = false
           AND COALESCE(needs_human, false) = false
           AND phone IS NOT NULL
           AND test_created_at IS NOT NULL
           AND test_created_at <= NOW() - INTERVAL '15 minutes'
           AND test_created_at > NOW() - INTERVAL '30 minutes'
         ORDER BY test_created_at ASC
         LIMIT 15`,
        [reseller.id]
      );

      for (const lead of checkin15Res.rows) {
        const instanceName = await resolveSalesInstanceName(reseller.id, lead.instance_name);
        if (!instanceName) continue;

        const firstName =
          lead.name && String(lead.name).trim().toLowerCase() !== 'cliente'
            ? String(lead.name).trim().split(/\s+/)[0]
            : '';

        const checkinMsg =
          `Oi${firstName ? `, ${firstName}` : ''}! 😊 Passando rapidinho pra saber se está tudo ok aí no teste — conseguiu abrir direitinho e está achando tudo que queria assistir? Se não encontrar algum filme, série ou canal, me fala o nome que eu procuro aqui pra você! 📺`;

        const fallbackJid = isPhoneJid(lead.phone) ? phoneToLidCache.get(lead.phone)?.jid || '' : '';
        const sent = await sendWhatsAppWithFallback(instanceName, lead.phone, fallbackJid, checkinMsg);
        if (sent.ok) {
          await pool.query(
            `UPDATE leads SET test_checkin_15m_sent = true, last_message = $1, last_interaction = NOW() WHERE id = $2`,
            [checkinMsg, lead.id]
          ).catch(() => {});
          await pool.query(
            `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
            [lead.id, checkinMsg]
          ).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 2000));
      }

      const endingSoonRes = await pool.query(
        `SELECT * FROM leads
         WHERE reseller_id = $1
           AND UPPER(COALESCE(stage, '')) = 'TESTE'
           AND COALESCE(test_ending_alert_sent, false) = false
           AND COALESCE(thinking_after_test, false) = false
           AND COALESCE(needs_human, false) = false
           AND phone IS NOT NULL
           AND test_created_at IS NOT NULL
           AND test_created_at <= NOW() - make_interval(mins => $2::int)
           AND test_created_at > NOW() - make_interval(mins => $3::int)
         ORDER BY test_created_at ASC
         LIMIT 15`,
        [reseller.id, endingSoonMin, endingMaxMin]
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
        }
        await new Promise((r) => setTimeout(r, 2000));
      }

      const endedNowRes = await pool.query(
        `SELECT * FROM leads
         WHERE reseller_id = $1
           AND UPPER(COALESCE(stage, '')) = 'TESTE'
           AND COALESCE(test_ended_alert_sent, false) = false
           AND COALESCE(thinking_after_test, false) = false
           AND COALESCE(needs_human, false) = false
           AND phone IS NOT NULL
           AND test_created_at IS NOT NULL
           AND test_created_at <= NOW() - make_interval(mins => $2::int)
           AND test_created_at >= NOW() - make_interval(mins => $3::int)
         ORDER BY test_created_at ASC
         LIMIT 15`,
        [reseller.id, endedMin, endedMaxMin]
      );

      for (const lead of endedNowRes.rows) {
        const instanceName = await resolveSalesInstanceName(reseller.id, lead.instance_name);
        if (!instanceName) continue;

        const firstName =
          lead.name && String(lead.name).trim().toLowerCase() !== 'cliente'
            ? String(lead.name).trim().split(/\s+/)[0]
            : '';

        const endedMsg =
          `Oi${firstName ? `, ${firstName}` : ''}! 📺 Seu teste grátis de ${trialLabel} acabou de encerrar.\n\n` +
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

      const trialLabel = getTrialLabelForReseller(reseller);
      const mensalEffective = getEffectivePlanPrice(reseller, 1, 1);
      const mensalNormal = getResellerPrices(reseller)[1][1];
      const precoTexto =
        reseller.promo_active && mensalEffective && mensalEffective !== mensalNormal
          ? `R$ ${formatBRL(mensalEffective)} (promoção, de R$ ${formatBRL(mensalNormal)})`
          : `R$ ${formatBRL(mensalNormal)}`;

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
           AND COALESCE(l.instance_name, '') NOT LIKE 'sigma_sup_%'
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
           AND COALESCE(l.instance_name, '') NOT LIKE 'sigma_sup_%'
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
          `Oi! Vi que conversamos por aqui, mas você ainda não chegou a experimentar o teste grátis de ${trialLabel} 📺 Quer testar agora?`,
          `Opa! Seu teste grátis de ${trialLabel} continua liberado aqui 😉 Me diz qual a marca da sua TV que te ajudo a colocar rapidinho!`,
          `Passando só pra lembrar que você pode testar nossos canais, filmes e séries grátis por ${trialLabel} (planos a partir de ${precoTexto}). Bora testar?`,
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
// 10. GESTOR (CLIENTES, IMPORTAÇÃO INOVE/NOTIFIQUE, COBRANÇAS EXCLUSIVAS E RENOVAÇÃO)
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
  custom_billings: [],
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

    const valorNum = Number(String(custom_amount ?? client.plan_price ?? DEFAULT_PLAN_PRICES[1][1]).replace(',', '.'));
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

app.post('/api/gestor/sincronizar', auth, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM resellers WHERE id = $1', [req.user.id]);
    const reseller = r.rows[0];
    const hasSigma = Boolean(getSigmaTokenForReseller(reseller));
    const hasNotifique = isNotifiqueReseller(reseller);

    if (!hasSigma && !hasNotifique) {
      return res.status(400).json({ error: 'Token da API Sigma ou Chave Notifique não configurado.' });
    }

    let list = [];
    let sourceLabel = 'Sigma';

    if (hasNotifique && !hasSigma) {
      sourceLabel = 'Notifique';
      const ntList = await listNotifiqueClients(reseller.gestor_token);
      list = ntList
        .filter((c) => {
          const st = String(c.status || c.situacao || '').trim().toUpperCase();
          const expMs = parseNotifiqueDateMs(c.vencimento || c.data_vencimento || c.expires_at);
          if (st.includes('INATIV') || st.includes('BLOQ') || st.includes('VENC') || st === 'EXPIRED') return false;
          if (!Number.isNaN(expMs) && expMs < Date.now()) return false;
          return true;
        })
        .map((c) => ({
          username: String(c.login || c.usuario || c.username || '').trim(),
          name: String(c.nome || c.name || '').trim() || null,
          whatsapp: c.whats || c.whatsapp || c.telefone || '',
          connections: Number(c.telas || c.conexoes || c.connections || 1) || 1,
          expires_at: c.vencimento || c.data_vencimento || c.expires_at || null,
        }));
    } else {
      const sigma = getSigmaClientForReseller(reseller);
      list = await sigma.listAllActiveCustomers();
    }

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
      const username = String(c.username || '').trim();
      if (!username) continue;
      activeUsernames.push(username.toLowerCase());

      const lead = leadMap.get(username.toLowerCase());
      const jid = normalizeWhatsappJid(c.whatsapp) || normalizeWhatsappJid(lead?.phone) || normalizeWhatsappJid(username);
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
          lead?.name || (c.name && c.name !== username ? c.name : null),
          Number(c.connections || 1),
          c.expires_at || null,
        ]
      );
      synced++;
    }

    if (activeUsernames.length > 0) {
      await pool.query(
        `DELETE FROM gestor_clients
         WHERE reseller_id = $1 AND LOWER(natv_username) <> ALL($2::text[])`,
        [req.user.id, activeUsernames]
      );
    }

    res.json({
      success: true,
      message: `${synced} cliente(s) ATIVOS sincronizados do ${sourceLabel} (${linked} com WhatsApp vinculado).`,
    });
  } catch (err) {
    console.error('❌ [POST /api/gestor/sincronizar SIGMA]:', err.message);
    res.status(500).json({ error: err.message || 'Erro ao sincronizar clientes com o Sigma.' });
  }
});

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
    res.status(500).json({ error: 'Erro ao carregar configurações do Gestor.' });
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
    res.status(500).json({ error: 'Erro ao salvar configurações do Gestor.' });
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

      let sigmaList = [];
      try {
        const sigma = getSigmaClientForReseller(reseller);
        sigmaList = await sigma.listAllCustomers({ is_trial: 'NO' });
      } catch {
        continue;
      }

      const mensalVal = formatBRL(getEffectivePlanPrice(reseller, 1, 1) || DEFAULT_PLAN_PRICES[1][1]);

      for (const c of sigmaList) {
        if (!c?.username || !c?.expires_at) continue;
        const expMs = Date.parse(c.expires_at);
        if (Number.isNaN(expMs)) continue;

        const diffDays = Math.floor((expMs - Date.now()) / (24 * 60 * 60 * 1000));
        const stageMap = { 3: '3d', 0: '0d', '-1': '-1d', '-3': '-3d', '-7': '-7d' };
        const stageKey = stageMap[String(diffDays)];
        if (!stageKey) continue;

        const stageCfg = gestorCfg.messages?.[stageKey];
        if (!stageCfg?.enabled) continue;

        const gcRes = await pool.query(
          `SELECT * FROM gestor_clients WHERE reseller_id = $1 AND LOWER(natv_username) = LOWER($2) LIMIT 1`,
          [reseller.id, String(c.username).trim()]
        );
        const gc = gcRes.rows[0];
        if (!gc?.whatsapp_jns || gc.auto_renew_alert === false) continue;
        if (gc.renewal_last_exp === String(c.expires_at) && gc.renewal_stage === stageKey) continue;

        const exclusiveTpl =
          gc.custom_billing_text ||
          (gc.custom_billing_id
            ? gestorCfg.custom_billings?.find((b) => b.id === gc.custom_billing_id)?.text
            : '');
        const template = exclusiveTpl || stageCfg.text;
        if (!template) continue;

        const expBr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(new Date(expMs));
        const msg = renderGestorTemplate(template, {
          nome: gc.client_name || c.name || 'Cliente',
          usuario: c.username,
          vencimento: expBr,
          plano: gc.plan_name || c.package || 'Plano Mensal',
          valor: gc.plan_price ? formatBRL(gc.plan_price) : mensalVal,
          telas: gc.screens || Number(c.connections || 1),
        });

        const sent = await sendWhatsAppText(instanceName, gc.whatsapp_jns, msg);
        if (!sent.ok) continue;

        await pool.query(
          `UPDATE gestor_clients SET renewal_last_exp = $1, renewal_stage = $2, exp_date = $1, updated_at = NOW() WHERE id = $3`,
          [String(c.expires_at), stageKey, gc.id]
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
            em: [sha256Lower('teste@sergiobot.com')],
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
// 13.5 MONITOR AUTOMÁTICO DO SERVIDOR (AVISA QUEDA E RETORNO NO WHATSAPP DE AVISOS)
// ==========================================
const natvOutageState = {
  isDown: false,
  consecutiveFails: 0,
  downSince: null,
};

async function notifyResellersNatvStatus(isDown, detail = '') {
  try {
    const resellersRes = await pool.query(
      `SELECT id, bot_name, support_whatsapp, alerts_whatsapp
       FROM resellers
       WHERE COALESCE(bot_active, true) = true
         AND (
           (alerts_whatsapp IS NOT NULL AND TRIM(alerts_whatsapp) <> '')
           OR (support_whatsapp IS NOT NULL AND TRIM(support_whatsapp) <> '')
         )`
    );

    const horaBr = new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date());

    for (const reseller of resellersRes.rows) {
      const targetNumber = getResellerAlertsPhone(reseller);
      if (!targetNumber) continue;

      const instRes = await pool.query(
        `SELECT instance_name FROM whatsapp_instances
         WHERE reseller_id = $1
         ORDER BY CASE WHEN COALESCE(bot_type, 'sales') = 'sales' THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 1`,
        [reseller.id]
      );
      const instanceName = instRes.rows[0]?.instance_name;
      if (!instanceName) continue;

      const botLabel = reseller.bot_name || DEFAULT_BOT_NAME;
      const msg = isDown
        ? `🚨 *Aviso: Painel Sigma Fora do Ar*\n\n` +
          `Detectamos instabilidade no servidor/API do Sigma às *${horaBr}* (${detail || 'sem resposta'}).\n\n` +
          `O *${botLabel}* continua respondendo seus clientes, mas novos testes e ativações automáticas dependem do retorno do Sigma. Assim que normalizar eu te aviso aqui! 🔄`
        : `✅ *Painel Sigma Normalizado!*\n\n` +
          `A conexão com a API do Sigma voltou ao normal às *${horaBr}*.\n\n` +
          `Os testes e ativações automáticas do *${botLabel}* já estão funcionando normalmente! 🚀`;

      await sendWhatsAppText(instanceName, targetNumber, msg);
      await new Promise((r) => setTimeout(r, 1500));
    }
  } catch (err) {
    console.error('❌ [MONITOR NATV] Erro ao notificar revendas:', err.message);
  }
}

async function checkNatvServerHealth() {
  if (!process.env.SIGMA_API_TOKEN) return;
  let downNow = false;
  let reason = '';

  try {
    const sigma = createSigmaClient({ token: process.env.SIGMA_API_TOKEN, baseUrl: SIGMA_API_BASE_URL, maxGetRetries: 0 });
    await sigma.getMe();
  } catch (err) {
    if (err instanceof SigmaApiError && (err.status >= 500 || err.status === 504)) {
      downNow = true;
      reason = `Erro HTTP ${err.status}`;
    } else if (!(err instanceof SigmaApiError)) {
      downNow = true;
      reason = 'Falha de conexão';
    }
  }

  if (downNow) {
    natvOutageState.consecutiveFails += 1;
    if (!natvOutageState.isDown && natvOutageState.consecutiveFails >= 2) {
      natvOutageState.isDown = true;
      natvOutageState.downSince = Date.now();
      await notifyResellersNatvStatus(true, reason);
    }
  } else {
    if (natvOutageState.isDown) {
      natvOutageState.isDown = false;
      natvOutageState.consecutiveFails = 0;
      natvOutageState.downSince = null;
      await notifyResellersNatvStatus(false);
    } else {
      natvOutageState.consecutiveFails = 0;
    }
  }
}

setInterval(checkNatvServerHealth, 5 * 60 * 1000);

// ==========================================
// 13.6 RANKING DE REVENDAS + PÁGINA SECRETA DO ADMIN
// ==========================================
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

    const startIso = startDate.toISOString();
    const endIso = endDate.toISOString();

    const result = await pool.query(
      `WITH sales_cte AS (
         SELECT reseller_id, COUNT(*)::int AS sales
         FROM processed_payments
         WHERE lead_id IS NOT NULL
           AND payment_id NOT LIKE 'wallet_%'
           AND created_at >= $1::timestamptz
           AND created_at < $2::timestamptz
         GROUP BY reseller_id
       ),
       tests_cte AS (
         SELECT reseller_id, COUNT(*)::int AS tests
         FROM leads
         WHERE test_created_at >= $1::timestamptz
           AND test_created_at < $2::timestamptz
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
      [startIso, endIso, req.user.id]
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

app.post('/admin-secreto/transferir', async (req, res) => {
  const secretKey = (process.env.ADMIN_SECRET_KEY || 'jose_master_2026').trim();
  const providedKey = String(req.query.key || req.body?.key || '').trim();
  if (providedKey !== secretKey) {
    return res.status(403).json({ error: 'Acesso negado' });
  }

  const fromId = String(req.body?.from_id || '').trim();
  const toId = String(req.body?.to_id || '').trim();
  const moveBalance = req.body?.move_balance !== false;
  const moveData = req.body?.move_data !== false;
  const moveConfig = Boolean(req.body?.move_config);

  if (!fromId || !toId || fromId === toId) {
    return res.status(400).json({ error: 'Selecione duas revendas diferentes.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const origRes = await client.query('SELECT * FROM resellers WHERE id = $1 FOR UPDATE', [fromId]);
    const destRes = await client.query('SELECT * FROM resellers WHERE id = $1 FOR UPDATE', [toId]);
    const orig = origRes.rows[0];
    const dest = destRes.rows[0];

    if (!orig || !dest) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Revenda de origem ou destino não encontrada.' });
    }

    let transferredAmount = 0;

    if (moveBalance) {
      transferredAmount = Number(orig.wallet_balance || 0);
      if (transferredAmount > 0) {
        await client.query('UPDATE resellers SET wallet_balance = 0 WHERE id = $1', [fromId]);
        await client.query(
          'UPDATE resellers SET wallet_balance = COALESCE(wallet_balance, 0) + $1::numeric WHERE id = $2',
          [transferredAmount, toId]
        );
        await client.query(
          `INSERT INTO wallet_transactions (reseller_id, type, category, amount, description)
           VALUES ($1, 'debit', 'admin_transfer', $2::numeric, $3)`,
          [fromId, transferredAmount, `Transferência de saldo para ${dest.name || dest.email}`]
        );
        await client.query(
          `INSERT INTO wallet_transactions (reseller_id, type, category, amount, description)
           VALUES ($1, 'recharge', 'admin_transfer', $2::numeric, $3)`,
          [toId, transferredAmount, `Saldo transferido de ${orig.name || orig.email}`]
        );
      }
    }

    if (moveData) {
      await client.query('UPDATE leads SET reseller_id = $1 WHERE reseller_id = $2', [toId, fromId]);
      await client.query('UPDATE processed_payments SET reseller_id = $1 WHERE reseller_id = $2', [toId, fromId]);
      await client.query('UPDATE reseller_expenses SET reseller_id = $1 WHERE reseller_id = $2', [toId, fromId]);
      await client.query(
        `UPDATE wallet_transactions SET reseller_id = $1 WHERE reseller_id = $2 AND category <> 'admin_transfer'`,
        [toId, fromId]
      );
      await client.query(
        `DELETE FROM gestor_clients
         WHERE reseller_id = $1
           AND LOWER(natv_username) IN (
             SELECT LOWER(natv_username) FROM gestor_clients WHERE reseller_id = $2
           )`,
        [fromId, toId]
      );
      await client.query('UPDATE gestor_clients SET reseller_id = $1 WHERE reseller_id = $2', [toId, fromId]);
    }

    if (moveConfig) {
      const unitCost = Number(orig.credit_unit_cost || 0);
      await client.query(
        `UPDATE resellers
         SET mp_access_token = COALESCE(NULLIF($1, ''), mp_access_token),
             support_whatsapp = COALESCE(NULLIF($2, ''), support_whatsapp),
             alerts_whatsapp = COALESCE(NULLIF($3, ''), alerts_whatsapp),
             watch_hub_code = COALESCE(NULLIF($4, ''), watch_hub_code),
             maxplayer_token = COALESCE(NULLIF($5, ''), maxplayer_token),
             bot_name = COALESCE(NULLIF($6, ''), bot_name),
             custom_prices = COALESCE($7, custom_prices),
             promo_prices = COALESCE($8, promo_prices),
             promo_active = COALESCE($9, promo_active),
             custom_apps = COALESCE($10, custom_apps),
             followup_settings = COALESCE($11, followup_settings),
             gestor_settings = COALESCE($12, gestor_settings),
             meta_ads_config = COALESCE($13, meta_ads_config),
             hd_player_host = COALESCE(NULLIF($14, ''), hd_player_host),
             credit_unit_cost = CASE WHEN $15::numeric > 0 THEN $15::numeric ELSE credit_unit_cost END
         WHERE id = $16`,
        [
          orig.mp_access_token,
          orig.support_whatsapp,
          orig.alerts_whatsapp,
          orig.watch_hub_code,
          orig.maxplayer_token,
          orig.bot_name,
          orig.custom_prices ? JSON.stringify(orig.custom_prices) : null,
          orig.promo_prices ? JSON.stringify(orig.promo_prices) : null,
          orig.promo_active,
          orig.custom_apps ? JSON.stringify(orig.custom_apps) : null,
          orig.followup_settings ? JSON.stringify(orig.followup_settings) : null,
          orig.gestor_settings ? JSON.stringify(orig.gestor_settings) : null,
          orig.meta_ads_config ? JSON.stringify(orig.meta_ads_config) : null,
          orig.hd_player_host,
          unitCost,
          toId,
        ]
      );
    }

    await client.query('COMMIT');
    res.json({
      success: true,
      message: `Transferência concluída! Saldo transferido: R$ ${formatBRL(transferredAmount)}.`,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('❌ [POST /admin-secreto/transferir]:', err.message);
    res.status(500).json({ error: `Erro ao transferir: ${err.message}` });
  } finally {
    client.release();
  }
});

app.post('/api/admin/ads/link-campaign', async (req, res) => {
  const secretKey = (process.env.ADMIN_SECRET_KEY || 'jose_master_2026').trim();
  const providedKey = String(
    req.query.key || req.query.token || req.body?.key || req.header('x-admin-token') || ''
  ).trim();
  if (providedKey !== secretKey) {
    return res.status(403).json({ ok: false, error: 'Acesso negado' });
  }

  try {
    const {
      reseller_id,
      meta_campaign_id,
      meta_adset_id,
      adset_id,
      ads_whatsapp,
      status
    } = req.body || {};

    const finalAdsetId = String(meta_adset_id || adset_id || '').trim();
    if (!reseller_id || !finalAdsetId) {
      return res.status(400).json({
        ok: false,
        error: 'Selecione o revendedor e informe o ID do conjunto de anúncios (adset_id).'
      });
    }

    const cleanWhatsapp = String(ads_whatsapp || '').replace(/\D/g, '');
    const cleanCampaignId = String(meta_campaign_id || '').trim() || null;
    const validStatus = status === 'PAUSED' ? 'PAUSED' : 'ACTIVE';

    await pool.query(
      `INSERT INTO reseller_ads_campaigns (
        reseller_id,
        meta_campaign_id,
        adset_id,
        meta_adset_id,
        ads_whatsapp,
        status,
        updated_at
      )
      VALUES ($1, $2, $3, $3, NULLIF($4, ''), $5, NOW())
      ON CONFLICT (reseller_id) DO UPDATE SET
        meta_campaign_id = COALESCE(EXCLUDED.meta_campaign_id, reseller_ads_campaigns.meta_campaign_id),
        adset_id = EXCLUDED.adset_id,
        meta_adset_id = EXCLUDED.meta_adset_id,
        ads_whatsapp = COALESCE(EXCLUDED.ads_whatsapp, reseller_ads_campaigns.ads_whatsapp),
        status = EXCLUDED.status,
        updated_at = NOW()`,
      [reseller_id, cleanCampaignId, finalAdsetId, cleanWhatsapp, validStatus]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error('[ADMIN_ADS_LINK] Erro ao vincular campanha:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/ads/unlink-campaign', async (req, res) => {
  const secretKey = (process.env.ADMIN_SECRET_KEY || 'jose_master_2026').trim();
  const providedKey = String(
    req.query.key || req.query.token || req.body?.key || req.header('x-admin-token') || ''
  ).trim();
  if (providedKey !== secretKey) {
    return res.status(403).json({ ok: false, error: 'Acesso negado' });
  }

  const reseller_id = String(req.body?.reseller_id || '').trim();
  if (!reseller_id) {
    return res.status(400).json({ ok: false, error: 'Selecione o revendedor.' });
  }

  try {
    await pool.query('DELETE FROM reseller_ads_campaigns WHERE reseller_id = $1', [reseller_id]);
    return res.json({ ok: true, message: 'Campanha desvinculada! Já pode subir uma nova direto pelo painel.' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin-secreto/set-panel', async (req, res) => {
  const secretKey = (process.env.ADMIN_SECRET_KEY || 'jose_master_2026').trim();
  const providedKey = String(req.query.key || req.body?.key || '').trim();
  if (providedKey !== secretKey) return res.status(403).json({ error: 'Acesso negado' });

  const { reseller_id, panel } = req.body || {};
  if (!reseller_id || !['LIFE', 'SLIM'].includes(panel)) {
    return res.status(400).json({ error: 'Dados inválidos.' });
  }

  const host = panel === 'LIFE' ? 'http://bsinxx.cc' : 'http://plus.lat';
  const sigmaUrl = panel === 'LIFE' ? 'https://life.sigma.vin' : null;

  await pool.query(
    'UPDATE resellers SET hd_player_host = $1, sigma_base_url = $2 WHERE id = $3',
    [host, sigmaUrl, reseller_id]
  );

  const updatedLeads = await pool.query(
    'UPDATE leads SET natv_domain = $1 WHERE reseller_id = $2',
    [host, reseller_id]
  );

  res.json({
    ok: true,
    message: `Painel travado em ${panel}! (${updatedLeads.rowCount} leads antigos atualizados para ${host})`,
  });
});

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
        r.natv_api_key, r.gestor_provider, r.gestor_token,
        r.hd_player_host, r.sigma_base_url, r.custom_apps,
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
        const isLife = isLifeSigmaReseller(r);
        const badge = vip
          ? '<span class="badge vip">VIP</span>'
          : Number(r.wallet_balance) > 0
            ? '<span class="badge ok">COM SALDO</span>'
            : '<span class="badge off">SEM SALDO</span>';
        const panelBadge = isLife
          ? '<span class="badge" style="background:#7c3aed;color:#fff">LIFE</span>'
          : '<span class="badge" style="background:#0284c7;color:#fff">SLIM</span>';

        const safeName = String(r.name || 'Sem nome').replace(/</g, '&lt;');
        const safeEmail = String(r.email || '').replace(/</g, '&lt;');

        return `
          <div class="row">
            <div class="row-top">
              <div style="flex:1">
                <div class="name">${safeName} ${badge} ${panelBadge}</div>
                <div class="email">${safeEmail}</div>
                <div style="display:flex;gap:8px;margin-top:10px">
                  <button onclick="setPanel('${r.id}','LIFE')" style="flex:1;padding:8px;border:none;border-radius:8px;background:#7c3aed;color:#fff;font-weight:700;cursor:pointer">Travar LIFE</button>
                  <button onclick="setPanel('${r.id}','SLIM')" style="flex:1;padding:8px;border:none;border-radius:8px;background:#0284c7;color:#fff;font-weight:700;cursor:pointer">Travar SLIM</button>
                </div>
              </div>
              <div class="wallet">R$ ${formatBRL(r.wallet_balance)}</div>
            </div>
            <div class="meta">
              <span>Host: <b>${r.hd_player_host || (isLife ? 'http://bsinxx.cc' : 'http://plus.lat')}</b></span>
              <span>Créditos: <b>${Number(r.natv_credits || 0)}</b></span>
              <span>Vendas 30d: <b>${r.sales_30d}</b></span>
              <span>Testes 30d: <b>${r.tests_30d}</b></span>
              <span>WhatsApp: <b>${r.wa_instances > 0 ? '✅' : '❌'}</b></span>
              <span>API (${r.gestor_provider || 'sigma'}): <b>${r.gestor_token || r.natv_api_key || '-'}</b></span>
            </div>
          </div>`;
      })
      .join('');

    const optionsHtml = rows
      .map((r) => `<option value="${r.id}">${String(r.name || r.email || r.id).replace(/</g, '&lt;')} — R$ ${formatBRL(r.wallet_balance)}</option>`)
      .join('');

    const optionsAdsHtml = rows
      .map((r) => `<option value="${r.id}">${String(r.name || r.email || r.id).replace(/</g, '&lt;')} (${r.id})</option>`)
      .join('');

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Painel Master - Sérgio</title>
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
    .badge.ok{background:#059669;color:#fff}
    .badge.off{background:#374151;color:#9ca3af}
  </style>
</head>
<body>
  <div class="wrap">
    <h1>👑 Painel Secreto — Revendas Sérgio</h1>
    <div class="grid">
      <div class="card"><small>Total de Revendas</small><strong>${totalResellers}</strong></div>
      <div class="card"><small>Usando WhatsApp</small><strong>${activeUsing}</strong></div>
      <div class="card green"><small>Total em Carteiras</small><strong>R$ ${formatBRL(totalWallet)}</strong></div>
      <div class="card"><small>Vendas (30 dias)</small><strong>${totalSales30d}</strong></div>
    </div>

    <div class="card" style="margin-bottom:18px;border-color:rgba(234,179,8,.35)">
      <div style="font-weight:700;color:#eab308;margin-bottom:10px">🔄 Transferir Saldo e Dados entre Revendas</div>
      <label style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">1. Revenda de ORIGEM (vai sair daqui):</label>
      <select id="fromReseller" style="width:100%;padding:10px;border-radius:8px;background:#0b0f14;color:#fff;border:1px solid rgba(255,255,255,.15);margin-bottom:10px">
        <option value="">Selecione a revenda antiga...</option>
        ${optionsHtml}
      </select>
      <label style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">2. Revenda de DESTINO (vai receber):</label>
      <select id="toReseller" style="width:100%;padding:10px;border-radius:8px;background:#0b0f14;color:#fff;border:1px solid rgba(255,255,255,.15);margin-bottom:10px">
        <option value="">Selecione a revenda nova...</option>
        ${optionsHtml}
      </select>
      <div style="display:flex;flex-direction:column;gap:6px;font-size:13px;margin-bottom:12px">
        <label><input type="checkbox" id="chkBal" checked /> Transferir saldo da carteira (R$)</label>
        <label><input type="checkbox" id="chkData" checked /> Transferir leads, histórico, vendas e clientes do gestor</label>
        <label><input type="checkbox" id="chkCfg" checked /> Copiar configurações (Mercado Pago, preços, apps, suporte)</label>
      </div>
      <button onclick="transferReseller()" style="width:100%;padding:12px;border:none;border-radius:10px;background:#eab308;color:#000;font-weight:700;font-size:14px;cursor:pointer">Transferir Agora</button>
    </div>

    <div id="adminAdsLinkCard" class="card" style="margin-bottom:18px;border-color:rgba(234,179,8,.35)">
      <div style="font-weight:700;color:#eab308;margin-bottom:10px">🔗 Vincular Campanha Meta (Ads)</div>

      <label for="adsLinkResellerId" style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">1. Selecione o Revendedor:</label>
      <select id="adsLinkResellerId" style="width:100%;padding:10px;border-radius:8px;background:#0b0f14;color:#fff;border:1px solid rgba(255,255,255,.15);margin-bottom:10px">
        <option value="">Selecione a revenda...</option>
        ${optionsAdsHtml}
      </select>

      <label for="adsLinkAdsetId" style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">2. ID do Conjunto de Anúncios (adset_id) *:</label>
      <input id="adsLinkAdsetId" type="text" inputmode="numeric" placeholder="Ex: 120214589632145" style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;background:#0b0f14;color:#fff;border:1px solid rgba(255,255,255,.15);margin-bottom:10px" />

      <label for="adsLinkCampaignId" style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">3. ID da Campanha (opcional):</label>
      <input id="adsLinkCampaignId" type="text" inputmode="numeric" placeholder="Ex: 120214589632100" style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;background:#0b0f14;color:#fff;border:1px solid rgba(255,255,255,.15);margin-bottom:10px" />

      <label for="adsLinkWhatsapp" style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">4. WhatsApp de Vendas da Campanha (com 55 + DDD):</label>
      <input id="adsLinkWhatsapp" type="tel" placeholder="Ex: 5551999999999" style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;background:#0b0f14;color:#fff;border:1px solid rgba(255,255,255,.15);margin-bottom:10px" />

      <label for="adsLinkStatus" style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">5. Status Inicial:</label>
      <select id="adsLinkStatus" style="width:100%;padding:10px;border-radius:8px;background:#0b0f14;color:#fff;border:1px solid rgba(255,255,255,.15);margin-bottom:12px">
        <option value="ACTIVE">Ativa (ACTIVE)</option>
        <option value="PAUSED">Pausada (PAUSED)</option>
      </select>

      <button type="button" id="btnVincularCampanhaMeta" onclick="vincularCampanhaMeta()" style="width:100%;padding:12px;border:none;border-radius:10px;background:#eab308;color:#000;font-weight:700;font-size:14px;cursor:pointer">
        Vincular Campanha Agora
      </button>
      
      <button type="button" onclick="desvincularCampanhaMeta()" style="width:100%;margin-top:8px;padding:10px;border:1px solid #ef4444;border-radius:10px;background:transparent;color:#f87171;font-weight:700;font-size:13px;cursor:pointer">
  Desvincular Campanha Atual
</button>

      <p id="adsLinkFeedback" style="margin:10px 0 0 0;font-size:13px;color:#9ca3af;word-break:break-word"></p>
    </div>

    <script>
    async function desvincularCampanhaMeta() {
  const feedback = document.getElementById('adsLinkFeedback');
  const reseller_id = document.getElementById('adsLinkResellerId')?.value || '';
  if (!reseller_id) {
    feedback.style.color = '#f87171';
    feedback.textContent = 'Selecione o revendedor primeiro.';
    return;
  }
  if (!confirm('Desvincular a campanha atual desta revenda?')) return;
  const resp = await fetch('/api/admin/ads/unlink-campaign?key=${encodeURIComponent(providedKey)}', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reseller_id })
  });
  const data = await resp.json();
  feedback.style.color = data.ok ? '#4ade80' : '#f87171';
  feedback.textContent = data.message || data.error;
}
    
    
      async function setPanel(reseller_id, panel) {
        const r = await fetch('/admin-secreto/set-panel?key=${encodeURIComponent(providedKey)}', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reseller_id, panel })
        });
        const d = await r.json();
        alert(d.message || d.error);
        if (d.ok) location.reload();
      }

      async function transferReseller() {
        const from_id = document.getElementById('fromReseller').value;
        const to_id = document.getElementById('toReseller').value;
        if (!from_id || !to_id || from_id === to_id) return alert('Selecione duas revendas diferentes.');
        if (!confirm('Confirma transferir os dados e o saldo selecionados para a revenda de destino?')) return;
        const r = await fetch('/admin-secreto/transferir?key=${encodeURIComponent(providedKey)}', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from_id,
            to_id,
            move_balance: document.getElementById('chkBal').checked,
            move_data: document.getElementById('chkData').checked,
            move_config: document.getElementById('chkCfg').checked
          })
        });
        const d = await r.json();
        alert(d.message || d.error || 'Concluído');
        if (d.success) location.reload();
      }

      async function vincularCampanhaMeta() {
        const feedback = document.getElementById('adsLinkFeedback');
        const btn = document.getElementById('btnVincularCampanhaMeta');
        const reseller_id = document.getElementById('adsLinkResellerId')?.value || '';
        const meta_adset_id = (document.getElementById('adsLinkAdsetId')?.value || '').trim();
        const meta_campaign_id = (document.getElementById('adsLinkCampaignId')?.value || '').trim();
        const ads_whatsapp = (document.getElementById('adsLinkWhatsapp')?.value || '').trim();
        const status = document.getElementById('adsLinkStatus')?.value || 'ACTIVE';

        if (!reseller_id || !meta_adset_id) {
          feedback.style.color = '#f87171';
          feedback.textContent = 'Selecione o revendedor e informe o ID do conjunto de anúncios.';
          return;
        }

        btn.disabled = true;
        feedback.style.color = '#eab308';
        feedback.textContent = 'Salvando vínculo...';

        try {
          const resp = await fetch('/api/admin/ads/link-campaign?key=${encodeURIComponent(providedKey)}', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reseller_id,
              meta_campaign_id,
              meta_adset_id,
              ads_whatsapp,
              status
            })
          });

          const data = await resp.json();
          if (!resp.ok || !data.ok) {
            throw new Error(data.error || 'Falha ao vincular campanha.');
          }

          const linkPonte = window.location.origin + '/ir/' + reseller_id;
          feedback.style.color = '#4ade80';
          feedback.textContent = 'Campanha vinculada com sucesso! Link ponte: ' + linkPonte;
        } catch (err) {
          feedback.style.color = '#f87171';
          feedback.textContent = 'Erro: ' + err.message;
        } finally {
          btn.disabled = false;
        }
      }
    </script>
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
// 13.7 DRE COMPLETO DA REVENDA
// ==========================================
function formatBrDateISO(dateObj) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dateObj);
}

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
      'SELECT wallet_balance, credit_unit_cost, custom_prices, natv_api_key, gestor_token, trial_started_at, trial_expires_at, trial_used FROM resellers WHERE id = $1',
      [req.user.id]
    );
    const reseller = resellerRes.rows[0] || {};
    const fallbackPlanPrice = Number(getResellerPrices(reseller)[1][1] || DEFAULT_PLAN_PRICES[1][1]);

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
             AND payment_id NOT LIKE 'wallet_%'
             AND created_at >= $2::timestamptz
             AND created_at < $3::timestamptz`,
          [req.user.id, startDate.toISOString(), endDate.toISOString(), fallbackPlanPrice]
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
             AND pp.payment_id NOT LIKE 'wallet_%'
             AND pp.created_at >= $2::timestamptz
             AND pp.created_at < $3::timestamptz
           ORDER BY pp.created_at DESC
           LIMIT 50`,
          [req.user.id, startDate.toISOString(), endDate.toISOString(), fallbackPlanPrice]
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
// 13.8 VARREDURA ATIVA BLINDADA (PLANO B)
// ==========================================
const RECOVERY_WINDOW_HOURS = Number(process.env.RECOVERY_WINDOW_HOURS || 48);
const RECOVERY_MIN_AGE_SEC = 150;
let missedSweepRunning = false;
const sweptMessageIds = new Set();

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
              r.natv_api_key, r.gestor_token, r.wallet_balance, r.trial_started_at, r.trial_expires_at, r.trial_used, r.bot_active,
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
             r.natv_api_key, r.gestor_token, r.wallet_balance, r.trial_started_at, r.trial_expires_at, r.trial_used, r.bot_active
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

          const ageSec = nowSec - ts;
          if (ageSec < RECOVERY_MIN_AGE_SEC || ageSec > RECOVERY_WINDOW_HOURS * 3600) continue;
          if (!canAttemptRecovery(`evo:${msgId}`)) continue;

          const pushName = String(m.pushName || '').trim();
          let resolvedJid = isPhoneJid(altJid) ? altJid : '';
          if (rawJid.endsWith('@lid') && !resolvedJid) {
            resolvedJid = await resolveLidToPhoneJid(instanceName, rawJid, pushName);
          }
          const targetJid = resolvedJid || rawJid;

          const lastFromMe = Math.max(
            latestFromMeByJid.get(rawJid) || 0,
            latestFromMeByJid.get(resolvedJid) || 0,
            latestFromMeByJid.get(altJid) || 0
          );
          if (lastFromMe >= ts) {
            markMessageSwept(msgId);
            continue;
          }

          const container = unwrapMessageContainer(m);
          const hasText = Boolean(extractIncomingText(container, m));
          const hasMedia = Boolean(container.audioMessage || container.pttMessage || container.imageMessage);
          if (!hasText && !hasMedia) {
            continue;
          }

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

setTimeout(runAllRecoveries, 30 * 1000);
setInterval(runAllRecoveries, 2 * 60 * 1000);

app.post('/api/leads/recover-unanswered', auth, async (req, res) => {
  try {
    const summary = await recoverUnansweredLeadsFromDb(req.user.id);
    res.json({ success: true, ...summary });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao recuperar leads sem resposta.' });
  }
});

// ==========================================
// NOVIDADES (VOD XTREAM + JOGOS DO DIA)
// ==========================================
const novidadesVodCache = { ts: 0, host: '', data: null };
const novidadesJogosCache = { ts: 0, dateKey: '', data: null };

function formatXtreamAddedDate(rawTs) {
  const num = Number(rawTs);
  if (!Number.isFinite(num) || num <= 0) return '';
  const ms = num > 1e12 ? num : num * 1000;
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date(ms));
  } catch {
    return '';
  }
}

app.get('/api/novidades/vod', auth, async (req, res) => {
  try {
    const effectiveHost = process.env.XTREAM_HOST || '';
    const effectiveUser = process.env.XTREAM_USER || process.env.NATV_CATALOG_USER || '';
    const effectivePass = process.env.XTREAM_PASS || process.env.NATV_CATALOG_PASS || '';

    if (!effectiveHost || !effectiveUser || !effectivePass) {
      return res.json({
        filmes: [],
        series: [],
        top10_filmes: [],
        top10_series: [],
        error: 'Credenciais Xtream não configuradas.',
      });
    }

    const hasHttps = /^https:\/\//i.test(String(effectiveHost));
    const proto = hasHttps ? 'https' : 'http';
    const cleanHost = String(effectiveHost)
      .replace(/^https?:\/\//i, '')
      .replace(/^xc:\/\//i, '')
      .replace(/\/.*$/, '')
      .trim();

    if (
      novidadesVodCache.data &&
      novidadesVodCache.host === cleanHost &&
      Date.now() - novidadesVodCache.ts < 60 * 60 * 1000 &&
      req.query.force !== '1'
    ) {
      return res.json(novidadesVodCache.data);
    }

    const fetchXtream = async (action) => {
      const url = `${proto}://${cleanHost}/player_api.php?username=${encodeURIComponent(
        effectiveUser
      )}&password=${encodeURIComponent(effectivePass)}&action=${action}`;
      try {
        const r = await fetchWithTimeout(
          url,
          {
            method: 'GET',
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              Accept: 'application/json, text/plain, */*',
            },
          },
          35000
        );
        if (!r.ok) {
          console.warn(`⚠️ [XTREAM ${action}] HTTP ${r.status} em ${cleanHost}`);
          return [];
        }
        const data = await r.json().catch(() => []);
        console.log(`🎬 [XTREAM ${action}] Retornou ${Array.isArray(data) ? data.length : 0} itens`);
        return Array.isArray(data) ? data : [];
      } catch (err) {
        console.error(`❌ [XTREAM ${action}] Falha em ${cleanHost}:`, err.message);
        return [];
      }
    };

    const [vodRaw, seriesRaw] = await Promise.all([
      fetchXtream('get_vod_streams'),
      fetchXtream('get_series'),
    ]);

    const mapVod = (item, idx) => {
      const ts = Number(item.added || item.last_modified || 0);
      const rating = Number(item.rating_5based || item.rating || 0);
      return {
        id: String(item.stream_id || item.series_id || idx),
        title: String(item.name || item.title || '').trim(),
        cover: String(item.stream_icon || item.cover || '').trim(),
        added: formatXtreamAddedDate(ts),
        rating: Number.isFinite(rating) ? rating : 0,
        _ts: Number.isFinite(ts) ? ts : 0,
      };
    };

    const filmesAll = vodRaw.map(mapVod).filter((i) => i.title);
    const seriesAll = seriesRaw.map(mapVod).filter((i) => i.title);

    const filmesRecentes = [...filmesAll]
      .sort((a, b) => b._ts - a._ts)
      .slice(0, 32)
      .map(({ _ts, ...rest }) => rest);

    const seriesRecentes = [...seriesAll]
      .sort((a, b) => b._ts - a._ts)
      .slice(0, 32)
      .map(({ _ts, ...rest }) => rest);

    const top10Filmes = [...filmesAll]
      .sort((a, b) => b.rating - a.rating || b._ts - a._ts)
      .slice(0, 10)
      .map(({ _ts, ...rest }) => rest);

    const top10Series = [...seriesAll]
      .sort((a, b) => b.rating - a.rating || b._ts - a._ts)
      .slice(0, 10)
      .map(({ _ts, ...rest }) => rest);

    const payload = {
      filmes: filmesRecentes,
      series: seriesRecentes,
      top10_filmes: top10Filmes,
      top10_series: top10Series,
    };

    if (filmesRecentes.length || seriesRecentes.length) {
      novidadesVodCache.ts = Date.now();
      novidadesVodCache.host = cleanHost;
      novidadesVodCache.data = payload;
    }

    res.json(payload);
  } catch (err) {
    console.error('❌ [GET /api/novidades/vod]:', err.message);
    res.status(500).json({ error: 'Erro ao carregar filmes e séries.' });
  }
});

app.get('/api/novidades/jogos', auth, async (req, res) => {
  try {
    const now = new Date();
    const dateBr = new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(now);

    const dateIso = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .format(now)
      .replace(/-/g, '');

    if (
      novidadesJogosCache.data &&
      novidadesJogosCache.dateKey === dateIso &&
      Date.now() - novidadesJogosCache.ts < 15 * 60 * 1000 &&
      req.query.force !== '1'
    ) {
      return res.json(novidadesJogosCache.data);
    }

    const leagues = [
      { slug: 'bra.1', label: 'Brasileirão Série A' },
      { slug: 'bra.2', label: 'Brasileirão Série B' },
      { slug: 'bra.copa_do_brasil', label: 'Copa do Brasil' },
      { slug: 'conmebol.libertadores', label: 'Libertadores' },
      { slug: 'conmebol.sudamericana', label: 'Sul-Americana' },
      { slug: 'uefa.champions', label: 'Champions League' },
      { slug: 'eng.1', label: 'Premier League' },
      { slug: 'esp.1', label: 'La Liga' },
      { slug: 'ita.1', label: 'Serie A Italiana' },
      { slug: 'ger.1', label: 'Bundesliga' },
      { slug: 'fra.1', label: 'Ligue 1' },
    ];

    const results = await Promise.allSettled(
      leagues.map(async (lg) => {
        const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${lg.slug}/scoreboard?dates=${dateIso}`;
        const r = await fetchWithTimeout(url, { method: 'GET' }, 7000);
        if (!r.ok) return [];
        const json = await r.json().catch(() => ({}));
        const events = Array.isArray(json?.events) ? json.events : [];
        return events.map((ev) => {
          const comp = ev?.competitions?.[0] || {};
          const competitors = Array.isArray(comp.competitors) ? comp.competitors : [];
          const home =
            competitors.find((c) => c.homeAway === 'home')?.team?.shortDisplayName ||
            competitors[0]?.team?.displayName ||
            'Mandante';
          const away =
            competitors.find((c) => c.homeAway === 'away')?.team?.shortDisplayName ||
            competitors[1]?.team?.displayName ||
            'Visitante';

          const eventDate = ev.date ? new Date(ev.date) : null;
          const timeBr =
            eventDate && !Number.isNaN(eventDate.getTime())
              ? new Intl.DateTimeFormat('pt-BR', {
                  timeZone: 'America/Sao_Paulo',
                  hour: '2-digit',
                  minute: '2-digit',
                  hour12: false,
                }).format(eventDate)
              : '--:--';

          const broadcasts = Array.isArray(comp.broadcasts)
            ? comp.broadcasts
                .flatMap((b) => (Array.isArray(b.names) ? b.names : []))
                .filter(Boolean)
            : [];

          return {
            id: String(ev.id || `${lg.slug}-${home}-${away}`),
            league: lg.label,
            home,
            away,
            time: timeBr,
            channels: broadcasts.length ? [...new Set(broadcasts)].join(', ') : '',
            status: String(ev?.status?.type?.shortDetail || ev?.status?.type?.description || ''),
            _sortTs: eventDate && !Number.isNaN(eventDate.getTime()) ? eventDate.getTime() : 0,
          };
        });
      })
    );

    const jogos = results
      .flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
      .sort((a, b) => a._sortTs - b._sortTs)
      .map(({ _sortTs, ...rest }) => rest);

    const payload = { date: dateBr, jogos };
    novidadesJogosCache.ts = Date.now();
    novidadesJogosCache.dateKey = dateIso;
    novidadesJogosCache.data = payload;

    res.json(payload);
  } catch (err) {
    console.error('❌ [GET /api/novidades/jogos]:', err.message);
    res.status(500).json({ error: 'Erro ao carregar jogos do dia.' });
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

  // ============================================================================
// MÓDULO ADS GERENCIADO (ADS DO SÉRGIO)
// ============================================================================
const META_SYSTEM_USER_TOKEN = (process.env.META_SYSTEM_USER_TOKEN || '').trim();
const META_AD_ACCOUNT_ID = (process.env.META_AD_ACCOUNT_ID || '').trim();
const META_TEMPLATE_ADSET_ID = (process.env.META_TEMPLATE_ADSET_ID || '').trim();
const META_TEMPLATE_AD_ID = (process.env.META_TEMPLATE_AD_ID || '').trim();
const META_MASTER_PIXEL_ID = (process.env.META_MASTER_PIXEL_ID || '').trim();
const META_ADS_FEE_MULTIPLIER = Number(process.env.META_ADS_FEE_MULTIPLIER || 1.15);
const META_ADS_MIN_RESERVE = Number(process.env.META_ADS_MIN_RESERVE || 10);

async function initManagedAdsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS reseller_ads_campaigns (
        reseller_id UUID PRIMARY KEY,
        ads_whatsapp TEXT,
        meta_campaign_id TEXT,
        adset_id TEXT,
        meta_adset_id TEXT,
        ad_id TEXT,
        daily_budget NUMERIC(10,2) DEFAULT 30,
        status TEXT DEFAULT 'PAUSED',
        last_billed_date TEXT,
        last_billed_spend NUMERIC(10,2) DEFAULT 0,
        total_billed NUMERIC(12,2) DEFAULT 0,
        last_sync_at TIMESTAMPTZ,
        last_sync_error TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`
      ALTER TABLE reseller_ads_campaigns
      ADD COLUMN IF NOT EXISTS meta_campaign_id TEXT,
      ADD COLUMN IF NOT EXISTS meta_adset_id TEXT,
      ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS last_sync_error TEXT;
    `);
    // Visitas à página ponte: permite comparar cliques no anúncio, visitas e conversas iniciadas.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS bridge_visits (
        id BIGSERIAL PRIMARY KEY,
        reseller_id UUID NOT NULL,
        visited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        user_agent TEXT,
        is_mobile BOOLEAN DEFAULT FALSE,
        referer TEXT
      );
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_bridge_visits_reseller_time
      ON bridge_visits (reseller_id, visited_at DESC);
    `);
    console.log('✅ Tabela reseller_ads_campaigns verificada com sucesso.');
  } catch (err) {
    console.error('❌ [INIT MANAGED ADS]:', err.message);
  }
}

initManagedAdsTable();

function getTodayBrKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

async function metaGraphRequest(endpoint, method = 'GET', bodyObj = null) {
  if (!META_SYSTEM_USER_TOKEN) {
    return { ok: false, error: 'META_SYSTEM_USER_TOKEN não configurado no EasyPanel.' };
  }
  const sep = endpoint.includes('?') ? '&' : '?';
  const url = `https://graph.facebook.com/v21.0/${endpoint.replace(/^\/+/, '')}${sep}access_token=${encodeURIComponent(META_SYSTEM_USER_TOKEN)}`;

  try {
    const opts = { method };
    if (bodyObj && method !== 'GET') {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(bodyObj);
    }
    const res = await fetchWithTimeout(url, opts, 20000);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.error_user_msg || data?.error?.message || `Meta API retornou HTTP ${res.status}`;
      return { ok: false, status: res.status, error: msg, data };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Sincroniza e debita o gasto de UMA revenda específica (usado pelo cron e ao abrir o painel)
async function syncSingleResellerAdsBilling(resellerId) {
  if (!META_SYSTEM_USER_TOKEN) {
    return { ok: false, error: 'META_SYSTEM_USER_TOKEN não configurado no servidor.' };
  }

  const { rows } = await pool.query(
    `SELECT c.*, r.wallet_balance, r.support_whatsapp, r.alerts_whatsapp, r.bot_name, r.natv_api_key, r.gestor_token
     FROM reseller_ads_campaigns c
     JOIN resellers r ON r.id = c.reseller_id
     WHERE c.reseller_id = $1`,
    [resellerId]
  );
  const row = rows[0];
  if (!row) return { ok: false, error: 'Campanha não encontrada.' };

  const targetObjectId = String(row.meta_adset_id || row.adset_id || row.meta_campaign_id || '').trim();
  if (!targetObjectId) {
    return { ok: false, error: 'Nenhum ID de conjunto (adset_id) ou campanha vinculado.' };
  }

  const todayKey = getTodayBrKey();

  // Tenta buscar insights no ID principal; se falhar e houver meta_campaign_id diferente, tenta na campanha
  let insRes = await metaGraphRequest(`${targetObjectId}/insights?fields=spend&date_preset=today`, 'GET');
  if (!insRes.ok && row.meta_campaign_id && String(row.meta_campaign_id).trim() !== targetObjectId) {
    const fallbackRes = await metaGraphRequest(
      `${String(row.meta_campaign_id).trim()}/insights?fields=spend&date_preset=today`,
      'GET'
    );
    if (fallbackRes.ok) insRes = fallbackRes;
  }

  if (!insRes.ok) {
    const errMsg = `Meta API (${targetObjectId}): ${insRes.error}`;
    console.error(`❌ [ADS SYNC FALHOU] Revenda ${String(resellerId).slice(0, 8)} -> ${errMsg}`);
    await pool.query(
      `UPDATE reseller_ads_campaigns SET last_sync_at = NOW(), last_sync_error = $1 WHERE reseller_id = $2`,
      [errMsg, resellerId]
    ).catch(() => {});
    return { ok: false, error: errMsg };
  }

  const currentSpend = Number(insRes.data?.data?.[0]?.spend || 0);
  const prevDate = row.last_billed_date || todayKey;
  const prevSpend = prevDate === todayKey ? Number(row.last_billed_spend || 0) : 0;
  const deltaSpend = Number((currentSpend - prevSpend).toFixed(2));

  let currentWallet = Number(row.wallet_balance || 0);
  let debitedNow = 0;

  // Revenda com chave VIP é ilimitada: o gasto é apenas registrado para exibição,
  // sem débito na carteira e sem pausa automática por saldo.
  const isVip = isVipReseller(row);

  if (deltaSpend >= 0.01) {
    const chargeAmount = Number((deltaSpend * META_ADS_FEE_MULTIPLIER).toFixed(2));
    if (!isVip) {
      await debitWallet(
        row.reseller_id,
        chargeAmount,
        'ads',
        `Consumo Ads (Meta R$ ${formatBRL(deltaSpend)} + ${Math.round((META_ADS_FEE_MULTIPLIER - 1) * 100)}%)`
      );
      currentWallet = Math.max(0, Number((currentWallet - chargeAmount).toFixed(2)));
      debitedNow = chargeAmount;
    }

    await pool.query(
      `UPDATE reseller_ads_campaigns
       SET last_billed_date = $1,
           last_billed_spend = $2,
           total_billed = COALESCE(total_billed, 0) + $3,
           last_sync_at = NOW(),
           last_sync_error = NULL,
           updated_at = NOW()
       WHERE reseller_id = $4`,
      [todayKey, currentSpend, isVip ? 0 : chargeAmount, row.reseller_id]
    );

    console.log(
      isVip
        ? `🟢 [ADS VIP] Revenda ${String(row.reseller_id).slice(0, 8)} | Gasto Meta Hoje: R$ ${formatBRL(currentSpend)} | Sem débito (chave ilimitada)`
        : `💸 [ADS BILLING] Revenda ${String(row.reseller_id).slice(0, 8)} | Gasto Meta Hoje: R$ ${formatBRL(currentSpend)} | Debitado: R$ ${formatBRL(chargeAmount)} | Saldo: R$ ${formatBRL(currentWallet)}`
    );
  } else {
    await pool.query(
      `UPDATE reseller_ads_campaigns
       SET last_billed_date = $1,
           last_billed_spend = $2,
           last_sync_at = NOW(),
           last_sync_error = NULL
       WHERE reseller_id = $3`,
      [todayKey, prevDate !== todayKey ? 0 : prevSpend, row.reseller_id]
    );
  }

  // Pausa automática se o saldo atingir a reserva mínima (VIP ilimitado nunca é pausado)
  if (!isVip && row.status === 'ACTIVE' && currentWallet <= META_ADS_MIN_RESERVE) {
    await metaGraphRequest(targetObjectId, 'POST', { status: 'PAUSED' });
    await pool.query(
      `UPDATE reseller_ads_campaigns SET status = 'PAUSED_NO_BALANCE', updated_at = NOW() WHERE reseller_id = $1`,
      [row.reseller_id]
    );
    console.warn(`⏸️ [ADS PAUSADO] Revenda ${String(row.reseller_id).slice(0, 8)} pausada por saldo baixo (R$ ${formatBRL(currentWallet)}).`);

    const notifyPhone = getResellerAlertsPhone(row) || (() => {
      const d = String(row.ads_whatsapp || '').replace(/\D/g, '');
      return d.length >= 10 ? (d.length <= 11 ? `55${d}` : d) : '';
    })();
    if (notifyPhone) {
      const instName = await resolveSalesInstanceName(row.reseller_id, null);
      const alertMsg =
        `⏸️ *Anúncio Pausado por Saldo Baixo*\n\n` +
        `Seu saldo na carteira chegou a *R$ ${formatBRL(currentWallet)}* (reserva de segurança para o ${row.bot_name || 'bot'} continuar respondendo seus clientes).\n\n` +
        `Recarregue sua carteira no painel e clique em *Ativar Anúncio* novamente para voltar a receber leads! 🚀`;
      await sendWhatsAppText(instName, notifyPhone, alertMsg).catch(() => {});
    }
  }

  return {
    ok: true,
    today_spend: currentSpend,
    debited_now: debitedNow,
    wallet_balance: currentWallet,
    is_vip: isVip,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bridgeMessagePage(title, text) {
  return `<html><body style="background:#0b0f14;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;padding:20px"><div><h3 style="margin:0 0 8px">${title}</h3><p style="color:#9ca3af;font-size:14px;margin:0">${text}</p></div></body></html>`;
}

app.get('/ir/:resellerId', async (req, res) => {
  const rawId = String(req.params.resellerId || '');
  // O ID pode chegar com espaços ou caracteres invisíveis (link colado com quebra de linha no anúncio).
  let resellerId = rawId;
  try {
    resellerId = decodeURIComponent(rawId);
  } catch {
    resellerId = rawId;
  }
  resellerId = resellerId.replace(/[\s\u200B-\u200D\uFEFF]/g, '');

  if (!UUID_RE.test(resellerId)) {
    console.warn(`⚠️ [GET /ir/:resellerId] ID de revenda inválido na URL: "${rawId}"`);
    return res
      .status(404)
      .send(bridgeMessagePage('Link do anúncio inválido', 'Confira o endereço cadastrado no anúncio.'));
  }

  try {
    const r = await pool.query(
      `SELECT r.name, r.bot_name, r.support_whatsapp, c.ads_whatsapp
       FROM resellers r
       LEFT JOIN reseller_ads_campaigns c ON c.reseller_id = r.id
       WHERE r.id = $1
       LIMIT 1`,
      [resellerId]
    );
    const row = r.rows[0];
    const rawPhone = row?.ads_whatsapp || row?.support_whatsapp || '';
    const digits = String(rawPhone).replace(/\D/g, '');
    if (digits.length < 10) {
      console.warn(`⚠️ [GET /ir/:resellerId] Revenda ${resellerId} sem WhatsApp de vendas cadastrado.`);
      return res
        .status(404)
        .send(bridgeMessagePage('Atendimento temporariamente indisponível', 'Tente novamente em instantes.'));
    }

    const phone = digits.length <= 11 ? `55${digits}` : digits;
    const msg = encodeURIComponent('Olá! Vim pelo anúncio e quero fazer o teste grátis.');
    const waUrl = `https://wa.me/${phone}?text=${msg}`;

    // Registra a visita sem atrasar a página: serve para comparar cliques, visitas e conversas.
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 500);
    const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent);
    // Robôs (rastreadores do Meta, pré-visualização de links) não contam como visita.
    const isBot = /bot|crawler|spider|facebookexternalhit|whatsapp|preview|headless/i.test(userAgent);
    if (!isBot) {
      pool
        .query(
          `INSERT INTO bridge_visits (reseller_id, user_agent, is_mobile, referer)
           VALUES ($1, $2, $3, $4)`,
          [resellerId, userAgent, isMobile, String(req.headers.referer || '').slice(0, 500)],
        )
        .catch((err) => console.warn('⚠️ [BRIDGE] Falha ao registrar visita:', err.message));
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Atendimento Oficial</title>
  ${
    META_MASTER_PIXEL_ID
      ? `<script>
    !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?
    n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;
    n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;
    t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,
    document,'script','https://connect.facebook.net/en_US/fbevents.js');
    fbq('init', '${META_MASTER_PIXEL_ID}');
    fbq('track', 'PageView');
    fbq('track', 'Contact');
  </script>`
      : ''
  }
  <style>
    body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0b0f14;color:#f3f4f6;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:20px}
    .box{width:100%;max-width:360px;background:#131a22;padding:28px;border-radius:16px;border:1px solid rgba(255,255,255,.1);box-shadow:0 20px 50px rgba(0,0,0,.4)}
    .btn{display:inline-block;margin-top:16px;padding:14px 24px;background:#25D366;color:#052e16;font-weight:700;text-decoration:none;border-radius:12px;width:100%;box-sizing:border-box;font-size:15px}
  </style>
</head>
<body>
  <div class="box">
    <h2 style="margin:0 0 8px">Conectando ao WhatsApp...</h2>
    <p style="color:#9ca3af;font-size:14px;margin:0">Aguarde um segundo ou toque no botão abaixo para iniciar seu teste grátis.</p>
    <a class="btn" href="${waUrl}">Abrir WhatsApp Agora</a>
  </div>
  <script>
    (function () {
      var target = ${JSON.stringify(waUrl)};
      var gone = false;
      function go() {
        if (gone) return;
        gone = true;
        // replace: a página ponte não fica no histórico, então o "voltar" não a abre de novo.
        window.location.replace(target);
      }
      if (!window.fbq) return setTimeout(go, 300);
      // Com Pixel: redireciona assim que ele termina de carregar (e envia o Contact),
      // ou após no máximo 800 ms, para não perder quem está esperando.
      var waited = 0;
      (function waitPixel() {
        if (gone) return;
        if (window.fbq.callMethod) return setTimeout(go, 120);
        if (waited >= 800) return go();
        waited += 50;
        setTimeout(waitPixel, 50);
      })();
    })();
  </script>
</body>
</html>`);
  } catch (err) {
    console.error(`❌ [GET /ir/:resellerId] id=${resellerId}:`, err.message);
    res
      .status(500)
      .send(bridgeMessagePage('Não foi possível abrir o atendimento', 'Tente novamente em instantes.'));
  }
});

app.get(['/api/ads/managed', '/api/ads/managed/status'], auth, async (req, res) => {
  try {
    const campCheck = await pool.query('SELECT * FROM reseller_ads_campaigns WHERE reseller_id = $1', [req.user.id]);
    const existingCamp = campCheck.rows[0];

    // Se a campanha estiver ACTIVE, sincroniza o gasto com a Meta ao abrir a aba (ou se force=1)
    if (existingCamp?.status === 'ACTIVE' && (existingCamp.meta_adset_id || existingCamp.adset_id)) {
      const lastSyncMs = existingCamp.last_sync_at ? new Date(existingCamp.last_sync_at).getTime() : 0;
      if (req.query.force === '1' || Date.now() - lastSyncMs > 60 * 1000) {
        await syncSingleResellerAdsBilling(req.user.id).catch(() => {});
      }
    }

    const [resellerRes, campRes, visitsRes] = await Promise.all([
      pool.query('SELECT id, name, wallet_balance, support_whatsapp, natv_api_key, gestor_token FROM resellers WHERE id = $1', [req.user.id]),
      pool.query('SELECT * FROM reseller_ads_campaigns WHERE reseller_id = $1', [req.user.id]),
      // Visitas à página ponte no dia de hoje (horário de Brasília).
      pool
        .query(
          `SELECT COUNT(*)::int AS total,
                  COUNT(*) FILTER (WHERE is_mobile)::int AS mobile
           FROM bridge_visits
           WHERE reseller_id = $1
             AND visited_at >= date_trunc('day', NOW() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'`,
          [req.user.id],
        )
        .catch(() => ({ rows: [{ total: 0, mobile: 0 }] })),
    ]);
    const reseller = resellerRes.rows[0] || {};
    const camp = campRes.rows[0] || {};
    const isVip = isVipReseller(reseller);
    const visits = visitsRes.rows[0] || { total: 0, mobile: 0 };

    res.json({
      configured_on_server: Boolean(META_SYSTEM_USER_TOKEN),
      fee_percent: Math.round((META_ADS_FEE_MULTIPLIER - 1) * 100),
      min_reserve: META_ADS_MIN_RESERVE,
      bridge_url: `${BASE_URL}/ir/${req.user.id}`,
      is_vip: isVip,
      unlimited: isVip,
      bridge_visits_today: Number(visits.total || 0),
      bridge_visits_mobile_today: Number(visits.mobile || 0),
      // VIP ilimitado: o painel nunca deve exibir "saldo insuficiente" para esta revenda
      wallet_balance: isVip ? Math.max(Number(reseller.wallet_balance || 0), 500) : Number(reseller.wallet_balance || 0),
      ads_whatsapp: camp.ads_whatsapp || reseller.support_whatsapp || '',
      daily_budget: Number(camp.daily_budget || 30),
      status: camp.status || 'PAUSED',
      adset_id: camp.meta_adset_id || camp.adset_id || null,
      meta_campaign_id: camp.meta_campaign_id || null,
      today_spend: Number(camp.last_billed_spend || 0),
      last_billed_spend: Number(camp.last_billed_spend || 0),
      total_billed: Number(camp.total_billed || 0),
      last_sync_at: camp.last_sync_at || null,
      last_sync_error: camp.last_sync_error || null,
    });
  } catch (err) {
    console.error('❌ [GET /api/ads/managed/status]:', err.message);
    res.status(500).json({ error: 'Erro ao carregar status do Ads gerenciado.' });
  }
});

app.post('/api/ads/managed/sync', auth, async (req, res) => {
  try {
    const result = await syncSingleResellerAdsBilling(req.user.id);
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'Não foi possível sincronizar com a Meta.' });
    }
    res.json({
      success: true,
      ...result,
      message:
        result.debited_now > 0
          ? `Sincronizado! Gasto hoje: R$ ${formatBRL(result.today_spend)} | Debitado: R$ ${formatBRL(result.debited_now)}.`
          : `Sincronizado com a Meta! Gasto hoje: R$ ${formatBRL(result.today_spend)}.`,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Erro ao sincronizar gasto.' });
  }
});

// ==========================================
// DUPLICAÇÃO DO CONJUNTO MODELO (META)
// ==========================================
// O Meta descontinuou o campo agregado "standard_enhancements" no criativo
// (erro 100 / subcode 3858504: "Creative should not include standard enhancements").
// Quando a duplicação profunda falha por esse motivo, tentamos estratégias
// alternativas, em ordem, até obter um conjunto utilizável.
const META_CREATIVE_FEATURES_OFF = {
  advantage_plus_creative: { enroll_status: 'OPT_OUT' },
  biz_ai: { enroll_status: 'OPT_OUT' },
  carousel_to_video: { enroll_status: 'OPT_OUT' },
  cv_transformation: { enroll_status: 'OPT_OUT' },
  enhance_cta: { enroll_status: 'OPT_OUT', customizations: { text_extraction: { enroll_status: 'OPT_OUT' } } },
  image_animation: { enroll_status: 'OPT_OUT' },
  image_brightness_and_contrast: { enroll_status: 'OPT_OUT' },
  image_templates: { enroll_status: 'OPT_OUT' },
  image_touchups: { enroll_status: 'OPT_OUT' },
  inline_comment: { enroll_status: 'OPT_OUT' },
  pac_relaxation: { enroll_status: 'OPT_OUT' },
  product_extensions: { enroll_status: 'OPT_OUT', customizations: { pe_carousel: { enroll_status: 'OPT_OUT' } } },
  replace_media_text: { enroll_status: 'OPT_OUT' },
  reveal_details_over_time: { enroll_status: 'OPT_OUT' },
  show_destination_blurbs: { enroll_status: 'OPT_OUT' },
  site_extensions: { enroll_status: 'OPT_OUT' },
  text_optimizations: { enroll_status: 'OPT_OUT' },
  text_translation: { enroll_status: 'OPT_OUT' },
};

function isStandardEnhancementsError(metaRes) {
  const subcode = metaRes?.data?.error?.error_subcode;
  const text = `${metaRes?.error || ''} ${metaRes?.data?.error?.error_user_title || ''} ${metaRes?.data?.error?.message || ''}`;
  return subcode === 3858504 || /standard enhancements|aprimoramentos padr[aã]o/i.test(text);
}

async function duplicateTemplateAdset(templateAdsetId, resellerName) {
  const renamePrefix = `[${String(resellerName || 'Revenda').slice(0, 20)}] `;
  const baseBody = {
    deep_copy: true,
    rename_options: { rename_prefix: renamePrefix },
    status_option: 'PAUSED',
  };

  // 1) Duplicação profunda (comportamento original)
  let copyRes = await metaGraphRequest(`${templateAdsetId}/copies`, 'POST', baseBody);
  if (copyRes.ok && copyRes.data?.copied_adset_id) {
    return { ok: true, adsetId: String(copyRes.data.copied_adset_id), strategy: 'deep_copy' };
  }

  const firstError = copyRes.error || 'verifique META_TEMPLATE_ADSET_ID';
  if (!isStandardEnhancementsError(copyRes)) {
    return { ok: false, error: firstError };
  }
  console.warn('⚠️ [ADS COPY] Duplicação profunda recusada pelo Meta (standard enhancements). Tentando recursos individuais.');

  // 2) Duplicação profunda enviando os recursos de criativo um a um, sem standard_enhancements
  const creativeParameters = JSON.stringify({
    degrees_of_freedom_spec: { creative_features_spec: META_CREATIVE_FEATURES_OFF },
  });
  copyRes = await metaGraphRequest(
    `${templateAdsetId}/copies?creative_parameters=${encodeURIComponent(creativeParameters)}`,
    'POST',
    baseBody
  );
  if (copyRes.ok && copyRes.data?.copied_adset_id) {
    console.log('✅ [ADS COPY] Conjunto duplicado com recursos de criativo individuais.');
    return { ok: true, adsetId: String(copyRes.data.copied_adset_id), strategy: 'deep_copy_creative_parameters' };
  }
  const secondError = copyRes.error || firstError;

  // 3) Duplicação rasa (só o conjunto) + recriação dos anúncios reaproveitando os criativos já existentes
  const shallowRes = await metaGraphRequest(`${templateAdsetId}/copies`, 'POST', { ...baseBody, deep_copy: false });
  if (shallowRes.ok && shallowRes.data?.copied_adset_id) {
    const newAdsetId = String(shallowRes.data.copied_adset_id);
    const [adsRes, accountRes] = await Promise.all([
      metaGraphRequest(`${templateAdsetId}/ads?fields=id,name,status,creative{id}&limit=50`, 'GET'),
      metaGraphRequest(`${templateAdsetId}?fields=account_id`, 'GET'),
    ]);
    const accountId = accountRes.data?.account_id;
    const templateAds = adsRes.data?.data || [];
    const failedAds = [];
    let created = 0;

    if (adsRes.ok && accountId) {
      for (const ad of templateAds) {
        const creativeId = ad?.creative?.id;
        if (!creativeId) {
          failedAds.push(`${ad?.id}: sem criativo`);
          continue;
        }
        const adRes = await metaGraphRequest(`act_${accountId}/ads`, 'POST', {
          name: ad.name || `${renamePrefix}Anúncio`,
          adset_id: newAdsetId,
          creative: { creative_id: String(creativeId) },
          // Criado como ACTIVE dentro de um conjunto PAUSED: só entrega depois que o conjunto for ativado
          status: 'ACTIVE',
        });
        if (adRes.ok) created += 1;
        else failedAds.push(`${ad.id}: ${adRes.error}`);
      }
    } else {
      failedAds.push(`não foi possível listar os anúncios do modelo (${adsRes.error || accountRes.error || 'erro desconhecido'})`);
    }

    console.log(`♻️ [ADS COPY] Conjunto ${newAdsetId} criado sem os anúncios do modelo. Anúncios recriados: ${created}/${templateAds.length}.`);
    if (failedAds.length) console.warn(`⚠️ [ADS COPY] Anúncios não recriados: ${failedAds.join(' | ')}`);

    return {
      ok: true,
      adsetId: newAdsetId,
      strategy: 'shallow_copy_reuse_creatives',
      adsCreated: created,
      adsFailed: failedAds,
    };
  }

  return { ok: false, error: `${secondError} | duplicação rasa: ${shallowRes.error || 'falhou'}` };
}

app.post('/api/ads/managed/start', auth, async (req, res) => {
  try {
    if (!META_SYSTEM_USER_TOKEN) {
      return res.status(400).json({ error: 'META_SYSTEM_USER_TOKEN ainda não configurado no servidor.' });
    }

    const [resellerRes, campRes] = await Promise.all([
      pool.query('SELECT * FROM resellers WHERE id = $1', [req.user.id]),
      pool.query('SELECT * FROM reseller_ads_campaigns WHERE reseller_id = $1', [req.user.id]),
    ]);
    const reseller = resellerRes.rows[0];
    const camp = campRes.rows[0] || {};
    const isVip = isVipReseller(reseller);

    const cleanWhats = String(req.body?.ads_whatsapp || camp.ads_whatsapp || '').replace(/\D/g, '');
    const budget = Number(String(req.body?.daily_budget || camp.daily_budget || 30).replace(',', '.'));

    if (cleanWhats.length < 10) {
      return res.status(400).json({ error: 'Salve primeiro o WhatsApp de vendas que vai receber os leads.' });
    }
    if (!Number.isFinite(budget) || budget < 10) {
      return res.status(400).json({ error: 'O orçamento diário mínimo é R$ 10,00.' });
    }

    // Chave VIP é ilimitada: não exige saldo mínimo para ativar a campanha
    const minNeeded = budget + META_ADS_MIN_RESERVE;
    if (!isVip && Number(reseller.wallet_balance || 0) < minNeeded) {
      return res.status(400).json({
        error: `Saldo insuficiente. Para rodar R$ ${formatBRL(budget)}/dia, tenha pelo menos R$ ${formatBRL(minNeeded)} na carteira (inclui R$ ${formatBRL(META_ADS_MIN_RESERVE)} de reserva para o bot responder os leads).`,
      });
    }

    const budgetCents = Math.round(budget * 100);
    let adsetId = String(camp.meta_adset_id || camp.adset_id || '').trim();
    let adId = camp.ad_id || '';

    let copyStrategy = null;
    if (!adsetId) {
      if (!META_TEMPLATE_ADSET_ID) {
        return res.status(400).json({ error: 'Nenhum conjunto vinculado e META_TEMPLATE_ADSET_ID não configurado.' });
      }
      const copyRes = await duplicateTemplateAdset(META_TEMPLATE_ADSET_ID, reseller.name);
      if (!copyRes.ok) {
        return res.status(400).json({
          error: `Meta recusou duplicar o conjunto modelo: ${copyRes.error}`,
        });
      }
      adsetId = copyRes.adsetId;
      copyStrategy = copyRes.strategy;
    }

    // Tenta ativar e atualizar orçamento no conjunto; se orçamento for CBO (na campanha), ativa o conjunto e tenta orçamento na campanha
    const updRes = await metaGraphRequest(adsetId, 'POST', {
      daily_budget: budgetCents,
      status: 'ACTIVE',
    });

    if (!updRes.ok) {
      const statusOnlyRes = await metaGraphRequest(adsetId, 'POST', { status: 'ACTIVE' });
      if (!statusOnlyRes.ok) {
        const hint = isStandardEnhancementsError(updRes) || isStandardEnhancementsError(statusOnlyRes)
          ? ' O criativo do conjunto modelo usa "aprimoramentos padrão", que o Meta descontinuou. Crie um conjunto modelo novo, com criativo novo, e atualize META_TEMPLATE_ADSET_ID.'
          : '';
        return res.status(400).json({ error: `Erro ao ativar conjunto na Meta: ${updRes.error}${hint}` });
      }
      if (camp.meta_campaign_id) {
        await metaGraphRequest(String(camp.meta_campaign_id).trim(), 'POST', {
          daily_budget: budgetCents,
          status: 'ACTIVE',
        }).catch(() => {});
      }
    }

    // Garante que a campanha pai esteja ativa: conjunto e anúncios ativos dentro de
    // uma campanha pausada não entregam. O conjunto copiado do modelo herda a campanha do modelo.
    let parentCampaignId = '';
    let campaignActivated = false;
    try {
      const campInfo = await metaGraphRequest(`${adsetId}?fields=campaign_id`, 'GET');
      parentCampaignId = String(campInfo.data?.campaign_id || '').trim();
      if (parentCampaignId) {
        const campActRes = await metaGraphRequest(parentCampaignId, 'POST', { status: 'ACTIVE' });
        campaignActivated = campActRes.ok;
        if (campActRes.ok) {
          console.log(`✅ [ADS START] Campanha ${parentCampaignId} ativada (conjunto ${adsetId}).`);
        } else {
          console.warn(`⚠️ [ADS START] Não foi possível ativar a campanha ${parentCampaignId}: ${campActRes.error}`);
        }
      } else {
        console.warn(`⚠️ [ADS START] Não foi possível identificar a campanha do conjunto ${adsetId}: ${campInfo.error || 'sem campaign_id'}`);
      }
    } catch (err) {
      console.warn('⚠️ [ADS START] Falha ao verificar a campanha pai:', err.message);
    }

    await pool.query(
      `INSERT INTO reseller_ads_campaigns
         (reseller_id, ads_whatsapp, adset_id, meta_adset_id, meta_campaign_id, ad_id, daily_budget, status, last_billed_date, updated_at)
       VALUES ($1, $2, $3, $3, $7, $4, $5, 'ACTIVE', $6, NOW())
       ON CONFLICT (reseller_id) DO UPDATE SET
         ads_whatsapp = EXCLUDED.ads_whatsapp,
         adset_id = EXCLUDED.adset_id,
         meta_adset_id = EXCLUDED.meta_adset_id,
         meta_campaign_id = COALESCE(NULLIF(EXCLUDED.meta_campaign_id, ''), reseller_ads_campaigns.meta_campaign_id),
         ad_id = COALESCE(EXCLUDED.ad_id, reseller_ads_campaigns.ad_id),
         daily_budget = EXCLUDED.daily_budget,
         status = 'ACTIVE',
         updated_at = NOW()`,
      [req.user.id, cleanWhats, adsetId, adId || null, budget, getTodayBrKey(), parentCampaignId || null]
    );

    // Já sincroniza o gasto imediatamente após ativar/atualizar
    await syncSingleResellerAdsBilling(req.user.id).catch(() => {});

    res.json({
      success: true,
      status: 'ACTIVE',
      adset_id: adsetId,
      daily_budget: budget,
      bridge_url: `${BASE_URL}/ir/${req.user.id}`,
      is_vip: isVip,
      unlimited: isVip,
      copy_strategy: copyStrategy,
      campaign_id: parentCampaignId || null,
      campaign_activated: campaignActivated,
      message: (isVip
        ? `Anúncio ativo e sincronizado! Orçamento: R$ ${formatBRL(budget)}/dia (chave VIP ilimitada, sem cobrança).`
        : `Anúncio ativo e sincronizado! Orçamento: R$ ${formatBRL(budget)}/dia (cobrança: gasto real + 15%).`)
        + (copyStrategy === 'shallow_copy_reuse_creatives'
          ? ' Atenção: os anúncios do conjunto não puderam ser copiados pelo Meta e foram recriados.'
          : '')
        + (parentCampaignId && !campaignActivated
          ? ' Atenção: não foi possível ativar a campanha pai no Meta; ative-a manualmente no Gerenciador de Anúncios, senão o conjunto não entrega.'
          : ''),
    });
  } catch (err) {
    console.error('❌ [POST /api/ads/managed/start]:', err.message);
    res.status(500).json({ error: 'Erro interno ao iniciar campanha.' });
  }
});

app.post('/api/ads/managed/pause', auth, async (req, res) => {
  try {
    const campRes = await pool.query('SELECT * FROM reseller_ads_campaigns WHERE reseller_id = $1', [req.user.id]);
    const camp = campRes.rows[0];
    const targetId = String(camp?.meta_adset_id || camp?.adset_id || '').trim();
    if (!targetId) {
      return res.status(400).json({ error: 'Nenhuma campanha ativa encontrada.' });
    }

    // Faz uma última apuração de gasto antes de pausar
    await syncSingleResellerAdsBilling(req.user.id).catch(() => {});

    const pauseRes = await metaGraphRequest(targetId, 'POST', { status: 'PAUSED' });
    if (!pauseRes.ok) {
      return res.status(400).json({ error: `Meta recusou pausar: ${pauseRes.error}` });
    }

    await pool.query(
      `UPDATE reseller_ads_campaigns SET status = 'PAUSED', updated_at = NOW() WHERE reseller_id = $1`,
      [req.user.id]
    );
    res.json({ success: true, status: 'PAUSED', message: 'Campanha pausada com sucesso!' });
  } catch (err) {
    console.error('❌ [POST /api/ads/managed/pause]:', err.message);
    res.status(500).json({ error: 'Erro interno ao pausar campanha.' });
  }
});

let managedAdsBillingRunning = false;

async function runManagedAdsBilling() {
  if (managedAdsBillingRunning || !META_SYSTEM_USER_TOKEN) return;
  managedAdsBillingRunning = true;

  try {
    const { rows } = await pool.query(`
      SELECT reseller_id
      FROM reseller_ads_campaigns
      WHERE status = 'ACTIVE'
        AND COALESCE(NULLIF(meta_adset_id, ''), NULLIF(adset_id, ''), NULLIF(meta_campaign_id, '')) IS NOT NULL
    `);

    for (const row of rows) {
      await syncSingleResellerAdsBilling(row.reseller_id).catch((err) => {
        console.error(`❌ [ADS BILLING ITEM ${row.reseller_id}]:`, err.message);
      });
      await new Promise((r) => setTimeout(r, 1000));
    }
  } catch (err) {
    console.error('❌ [RUN MANAGED ADS BILLING]:', err.message);
  } finally {
    managedAdsBillingRunning = false;
  }
}

setTimeout(runManagedAdsBilling, 15 * 1000);
setInterval(runManagedAdsBilling, 15 * 60 * 1000);

// ============================================================================
// MÓDULO SITE SERGIOTV (CONFIG CMS + TRACKING DE CLIQUES + GERADOR DE TESTE)
// - GET  /api/sergiotv/config        (público — entrega vídeos/textos salvos no admin)
// - GET  /api/sergiotv/admin/config  (protegido — config + cliques + funil + leads)
// - POST /api/sergiotv/admin/config  (protegido — salva vídeos/textos/config)
// - POST /api/sergiotv/track         (público — registra cada clique/etapa)
// - POST /api/sergiotv/test          (público — cria lead e gera teste real)
// ============================================================================

const SERGIOTV_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sergiotvIpHits = new Map();

async function initSergioTvTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sergiotv_config (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS sergiotv_events (
        id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        session_id TEXT,
        event_type TEXT NOT NULL,
        device_id TEXT,
        device_tier TEXT,
        app_name TEXT,
        step TEXT,
        meta JSONB DEFAULT '{}'::jsonb,
        ip_hash TEXT,
        user_agent TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sergiotv_events_created ON sergiotv_events (created_at DESC);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sergiotv_events_type ON sergiotv_events (event_type, created_at DESC);`);
    console.log('✅ Tabelas sergiotv_config e sergiotv_events verificadas.');
  } catch (err) {
    console.error('❌ [INIT SERGIOTV TABLES]:', err.message);
  }
}

initSergioTvTables();

function isSergioTvAdminAuthorized(req) {
  const expected = (
    process.env.SERGIOTV_ADMIN_KEY ||
    process.env.ADMIN_SECRET_KEY ||
    'sergiotv2026'
  ).trim();
  const provided = String(
    req.header('x-admin-key') ||
      req.query?.key ||
      req.body?.admin_key ||
      req.body?.key ||
      ''
  ).trim();

  if (!expected || !provided) return false;
  const bufA = Buffer.from(expected, 'utf8');
  const bufB = Buffer.from(provided, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getSergioTvIpHash(req) {
  const rawIp =
    String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    '';
  if (!rawIp) return '';
  return crypto.createHash('sha256').update(rawIp).digest('hex').slice(0, 24);
}

function checkSergioTvRateLimit(ipHash, maxPerHour = 5) {
  if (!ipHash) return true;
  const now = Date.now();
  const windowMs = 60 * 60 * 1000;
  const hits = (sergiotvIpHits.get(ipHash) || []).filter((ts) => now - ts < windowMs);
  sergiotvIpHits.set(ipHash, hits);
  return hits.length < maxPerHour;
}

function recordSergioTvIpHit(ipHash) {
  if (!ipHash) return;
  const now = Date.now();
  const windowMs = 60 * 60 * 1000;
  const hits = (sergiotvIpHits.get(ipHash) || []).filter((ts) => now - ts < windowMs);
  hits.push(now);
  sergiotvIpHits.set(ipHash, hits);
  if (sergiotvIpHits.size > 2000) {
    const oldestKey = sergiotvIpHits.keys().next().value;
    sergiotvIpHits.delete(oldestKey);
  }
}

async function getSergioTvStoredConfig() {
  const r = await pool.query('SELECT config_json, updated_at FROM sergiotv_config WHERE id = 1');
  return {
    config: r.rows[0]?.config_json && typeof r.rows[0].config_json === 'object' ? r.rows[0].config_json : {},
    updated_at: r.rows[0]?.updated_at || null,
  };
}

function stripSensitiveSergioTvConfig(cfg) {
  const clone = { ...(cfg || {}) };
  delete clone.admin_key;
  delete clone.key;
  delete clone.reseller_id;
  delete clone.sigma_token;
  delete clone.notifique_token;
  delete clone.api_key;
  return clone;
}

async function resolveSergioTvReseller(storedConfig = {}) {
  const envId = String(process.env.SERGIOTV_RESELLER_ID || '').trim();
  const cfgId = String(storedConfig?.reseller_id || '').trim();

  for (const candidate of [envId, cfgId]) {
    if (candidate && SERGIOTV_UUID_RE.test(candidate)) {
      const r = await pool.query('SELECT * FROM resellers WHERE id = $1 LIMIT 1', [candidate]);
      if (r.rows[0]) return r.rows[0];
    }
  }

  const fallback = await pool.query(
    `SELECT * FROM resellers
     WHERE LOWER(COALESCE(name, '')) LIKE '%plus%'
     ORDER BY updated_at DESC NULLS LAST
     LIMIT 1`
  );
  return fallback.rows[0] || null;
}

// 1A. Config pública (sem expor tokens ou reseller_id)
app.get('/api/sergiotv/config', async (req, res) => {
  try {
    const { config, updated_at } = await getSergioTvStoredConfig();
    res.json({
      ok: true,
      config: stripSensitiveSergioTvConfig(config),
      updated_at,
    });
  } catch (err) {
    console.error('❌ [GET /api/sergiotv/config]:', err.message);
    res.status(500).json({ ok: false, error: 'Erro ao carregar configurações do site.' });
  }
});

// 1B. Painel Admin Secreto — leitura de config + estatísticas de cliques + leads gerados
app.get('/api/sergiotv/admin/config', async (req, res) => {
  if (!isSergioTvAdminAuthorized(req)) {
    return res.status(403).json({ ok: false, error: 'Chave de admin inválida ou ausente.' });
  }

  try {
    const [stored, statsRes, byDeviceRes, byTierRes, recentRes, leadsRes] = await Promise.all([
      getSergioTvStoredConfig(),
      pool.query(`
        SELECT
          COUNT(*)::int AS total_events,
          COUNT(*) FILTER (WHERE event_type IN ('page_view', 'pageview', 'visit'))::int AS page_views,
          COUNT(*) FILTER (WHERE event_type IN ('device_click', 'select_device', 'tv_click'))::int AS device_clicks,
          COUNT(*) FILTER (WHERE event_type IN ('video_play', 'play_video', 'main_video_play'))::int AS video_plays,
          COUNT(*) FILTER (WHERE event_type IN ('test_click', 'open_test', 'generate_test_click'))::int AS test_clicks,
          COUNT(*) FILTER (WHERE event_type = 'test_created')::int AS tests_created,
          COUNT(*) FILTER (WHERE created_at >= DATE_TRUNC('day', NOW() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')::int AS today_events,
          COUNT(DISTINCT NULLIF(session_id, ''))::int AS unique_sessions
        FROM sergiotv_events
      `),
      pool.query(`
        SELECT COALESCE(NULLIF(device_id, ''), 'geral') AS device_id, COUNT(*)::int AS clicks
        FROM sergiotv_events
        WHERE device_id IS NOT NULL AND TRIM(device_id) <> ''
        GROUP BY COALESCE(NULLIF(device_id, ''), 'geral')
        ORDER BY clicks DESC
        LIMIT 20
      `),
      pool.query(`
        SELECT COALESCE(NULLIF(device_tier, ''), 'indefinido') AS device_tier, COUNT(*)::int AS clicks
        FROM sergiotv_events
        WHERE device_tier IS NOT NULL AND TRIM(device_tier) <> ''
        GROUP BY COALESCE(NULLIF(device_tier, ''), 'indefinido')
        ORDER BY clicks DESC
      `),
      pool.query(`
        SELECT id, session_id, event_type, device_id, device_tier, app_name, step, meta, created_at
        FROM sergiotv_events
        ORDER BY created_at DESC
        LIMIT 100
      `),
      pool.query(`
        SELECT id, meta, device_id, device_tier, app_name, created_at
        FROM sergiotv_events
        WHERE event_type = 'test_created'
        ORDER BY created_at DESC
        LIMIT 100
      `),
    ]);

    const reseller = await resolveSergioTvReseller(stored.config);

    res.json({
      ok: true,
      config: stored.config,
      updated_at: stored.updated_at,
      reseller: reseller
        ? {
            id: reseller.id,
            name: reseller.name,
            email: reseller.email,
            panel: isLifeSigmaReseller(reseller) ? 'LIFE' : 'SLIM',
            host: getResellerHdPlayerHost(reseller),
            trial_hours: getTrialHoursForReseller(reseller),
            provider: isNotifiqueReseller(reseller)
              ? 'notifique'
              : getSigmaTokenForReseller(reseller)
                ? 'sigma'
                : 'none',
            is_vip: isVipReseller(reseller),
          }
        : null,
      stats: statsRes.rows[0] || {},
      by_device: byDeviceRes.rows,
      by_tier: byTierRes.rows,
      recent_events: recentRes.rows,
      leads: leadsRes.rows.map((row) => ({
        id: row.id,
        created_at: row.created_at,
        device_id: row.device_id || '',
        device_tier: row.device_tier || '',
        app_name: row.app_name || '',
        ...(row.meta && typeof row.meta === 'object' ? row.meta : {}),
      })),
    });
  } catch (err) {
    console.error('❌ [GET /api/sergiotv/admin/config]:', err.message);
    res.status(500).json({ ok: false, error: 'Erro ao carregar dados do admin SERGIOTV.' });
  }
});

// 1C. Painel Admin Secreto — salvar vídeos, textos e configurações
app.post('/api/sergiotv/admin/config', async (req, res) => {
  if (!isSergioTvAdminAuthorized(req)) {
    return res.status(403).json({ ok: false, error: 'Chave de admin inválida ou ausente.' });
  }

  try {
    const incoming =
      req.body?.config && typeof req.body.config === 'object'
        ? req.body.config
        : req.body && typeof req.body === 'object'
          ? req.body
          : null;

    if (!incoming) {
      return res.status(400).json({ ok: false, error: 'JSON de configuração inválido.' });
    }

    const cleanIncoming = { ...incoming };
    delete cleanIncoming.admin_key;
    delete cleanIncoming.key;
    delete cleanIncoming.sigma_token;
    delete cleanIncoming.notifique_token;

    if (cleanIncoming.reseller_id && !SERGIOTV_UUID_RE.test(String(cleanIncoming.reseller_id).trim())) {
      return res.status(400).json({ ok: false, error: 'reseller_id inválido (use o UUID da revenda).' });
    }

    const current = await getSergioTvStoredConfig();
    const merged = { ...current.config, ...cleanIncoming };

    await pool.query(
      `INSERT INTO sergiotv_config (id, config_json, updated_at)
       VALUES (1, $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET
         config_json = $1::jsonb,
         updated_at = NOW()`,
      [JSON.stringify(merged)]
    );

    res.json({ ok: true, success: true, config: merged });
  } catch (err) {
    console.error('❌ [POST /api/sergiotv/admin/config]:', err.message);
    res.status(500).json({ ok: false, error: 'Erro ao salvar configurações do SERGIOTV.' });
  }
});

// 2. Registro de cliques e eventos do site
app.post('/api/sergiotv/track', async (req, res) => {
  try {
    const body = req.body || {};
    const eventType = String(body.event_type || body.event || body.type || body.action || '').trim().slice(0, 80);
    if (!eventType) {
      return res.status(400).json({ ok: false, error: 'event_type obrigatório.' });
    }

    const sessionId = String(body.session_id || body.sessionId || '').trim().slice(0, 120) || null;
    const deviceId = String(body.device_id || body.device || body.tv || '').trim().slice(0, 80) || null;
    const deviceTier = String(body.device_tier || body.tier || body.version || body.model_type || '').trim().slice(0, 40) || null;
    const appName = String(body.app_name || body.app || '').trim().slice(0, 80) || null;
    const step = String(body.step || body.section || '').trim().slice(0, 80) || null;

    const rawMeta = body.meta && typeof body.meta === 'object' ? body.meta : {};
    const safeMeta = JSON.stringify(rawMeta).length <= 4000 ? rawMeta : {};

    await pool.query(
      `INSERT INTO sergiotv_events
         (session_id, event_type, device_id, device_tier, app_name, step, meta, ip_hash, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
      [
        sessionId,
        eventType,
        deviceId,
        deviceTier,
        appName,
        step,
        JSON.stringify(safeMeta),
        getSergioTvIpHash(req) || null,
        String(req.headers['user-agent'] || '').slice(0, 240) || null,
      ]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error('❌ [POST /api/sergiotv/track]:', err.message);
    res.status(500).json({ ok: false, error: 'Erro ao registrar evento.' });
  }
});

// 3. Geração de teste real conectado ao painel do plus tv (Notifique ou Sigma)
app.post('/api/sergiotv/test', async (req, res) => {
  try {
    const body = req.body || {};
    const cleanName = String(body.name || body.nome || 'Cliente SERGIOTV').trim().slice(0, 80) || 'Cliente SERGIOTV';
    const cleanEmail = String(body.email || '').trim().toLowerCase();
    const rawPhone = String(body.phone || body.whatsapp || body.telefone || '').trim();
    const cleanWhats = getCleanBrazilWhats(rawPhone);
    const appName = String(body.app_name || body.app || 'ZUXO PLAYER').trim().slice(0, 80);
    const deviceId = String(body.device_id || body.device || body.tv || '').trim().slice(0, 80) || null;
    const deviceTier = String(body.device_tier || body.tier || body.version || '').trim().slice(0, 40) || null;
    const sessionId = String(body.session_id || body.sessionId || '').trim().slice(0, 120) || null;

    if (!isValidEmail(cleanEmail)) {
      return res.status(400).json({
        ok: false,
        error: 'Informe um e-mail válido para liberar o seu teste grátis.',
      });
    }
    if (!cleanWhats) {
      return res.status(400).json({
        ok: false,
        error: 'Informe seu WhatsApp com DDD (ex: 51999998888).',
      });
    }

    const { config: storedConfig } = await getSergioTvStoredConfig();
    const reseller = await resolveSergioTvReseller(storedConfig);
    if (!reseller) {
      return res.status(500).json({
        ok: false,
        error: 'Conta da revenda SERGIOTV não localizada. Defina SERGIOTV_RESELLER_ID no EasyPanel.',
      });
    }
    if (!getSigmaTokenForReseller(reseller) && !isNotifiqueReseller(reseller)) {
      return res.status(500).json({
        ok: false,
        error: 'A revenda vinculada não possui Token Sigma nem Chave Notifique configurada.',
      });
    }

    const phoneJid = `${cleanWhats}@s.whatsapp.net`;
    const cleanPhone10 = cleanWhats.slice(-10);
    const salesInstance = await resolveSalesInstanceName(reseller.id, null);

    const existingRes = await pool.query(
      `SELECT * FROM leads
       WHERE reseller_id = $1
         AND COALESCE(instance_name, '') NOT LIKE 'sigma_sup_%'
         AND (
           phone = $2
           OR ($3 <> '' AND phone NOT LIKE '%@lid' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3)
           OR LOWER(COALESCE(email, '')) = $4
         )
       ORDER BY last_interaction DESC NULLS LAST
       LIMIT 1`,
      [reseller.id, phoneJid, cleanPhone10, cleanEmail]
    );

    let lead = existingRes.rows[0] || null;
    const trialHours = getTrialHoursForReseller(reseller);
    const existingAgeMin = lead?.test_created_at
      ? (Date.now() - new Date(lead.test_created_at).getTime()) / 60000
      : Infinity;
    const hasReusableTest = Boolean(
      lead?.natv_username &&
      lead?.natv_password &&
      Number.isFinite(existingAgeMin) &&
      existingAgeMin >= 0 &&
      existingAgeMin < trialHours * 60
    );

    const ipHash = getSergioTvIpHash(req);
    if (!hasReusableTest && !checkSergioTvRateLimit(ipHash, 5)) {
      return res.status(429).json({
        ok: false,
        error: 'Limite de testes por hora atingido neste dispositivo. Aguarde um pouco ou chame no WhatsApp.',
      });
    }

    if (!lead) {
      const ins = await pool.query(
        `INSERT INTO leads (reseller_id, phone, name, email, chosen_app, last_message, instance_name, last_client_message_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         RETURNING *`,
        [
          reseller.id,
          phoneJid,
          cleanName,
          cleanEmail,
          appName,
          `[Site SERGIOTV] Solicitou teste (${deviceId || 'aparelho'} / ${appName})`,
          salesInstance,
        ]
      );
      lead = ins.rows[0];
    } else {
      await pool.query(
        `UPDATE leads
         SET name = COALESCE(NULLIF($1, ''), name),
             email = $2,
             chosen_app = COALESCE(NULLIF($3, ''), chosen_app),
             last_interaction = now(),
             archived = false
         WHERE id = $4`,
        [cleanName, cleanEmail, appName, lead.id]
      );
      lead.name = cleanName || lead.name;
      lead.email = cleanEmail;
      if (appName) lead.chosen_app = appName;
    }

    const testRes = await createNatvTestForLead(reseller, lead, cleanEmail, false);
    if (!testRes.ok) {
      return res.status(400).json({
        ok: false,
        error: testRes.error || 'Não foi possível gerar o teste agora.',
      });
    }

    if (!testRes.reused) {
      recordSergioTvIpHit(ipHash);
    }

    const isLife = isLifeSigmaReseller(reseller);
    const resolvedHost = getResellerHdPlayerHost(reseller) || testRes.dominio || (isLife ? 'http://bsinxx.cc' : 'http://plus.lat');
    const webplayerUrl = isLife ? 'http://blackweb.cc' : 'http://slim.webplayer.top';
    const formattedMessage = formatRealTestMessage(reseller, lead, {
      ...testRes,
      dominio: resolvedHost,
    });

    pool.query(
      `INSERT INTO sergiotv_events
         (session_id, event_type, device_id, device_tier, app_name, step, meta, ip_hash, user_agent)
       VALUES ($1, 'test_created', $2, $3, $4, 'test_done', $5::jsonb, $6, $7)`,
      [
        sessionId,
        deviceId,
        deviceTier,
        appName,
        JSON.stringify({
          lead_id: lead.id,
          name: cleanName,
          email: cleanEmail,
          phone: cleanWhats,
          username: testRes.usuario,
          reused: Boolean(testRes.reused),
        }),
        ipHash || null,
        String(req.headers['user-agent'] || '').slice(0, 240) || null,
      ]
    ).catch(() => {});

    if (storedConfig.send_whatsapp_on_test !== false && !testRes.reused && salesInstance) {
      sendWhatsAppReliable(salesInstance, phoneJid, formattedMessage, 'SERGIOTV SITE TESTE').catch(() => {});
    }

    res.json({
      ok: true,
      reused: Boolean(testRes.reused),
      trial_hours: trialHours,
      trial_label: getTrialLabelForReseller(reseller),
      panel: isLife ? 'LIFE' : 'SLIM',
      app_name: lead.chosen_app || appName,
      usuario: testRes.usuario,
      senha: testRes.senha || '',
      dominio: resolvedHost,
      username: testRes.usuario,
      password: testRes.senha || '',
      host: resolvedHost,
      watch_hub_code: reseller.watch_hub_code || '',
      webplayer_url: webplayerUrl,
      needs_clouddy_setup: String(lead.chosen_app || appName).toUpperCase().includes('CLOUDDY'),
      formatted_message: formattedMessage,
    });
  } catch (err) {
    console.error('❌ [POST /api/sergiotv/test]:', err.message);
    res.status(500).json({ ok: false, error: 'Erro interno ao gerar teste no SERGIOTV.' });
  }
});


  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`API do Sérgio (Sigma) rodando na porta ${PORT}`));


