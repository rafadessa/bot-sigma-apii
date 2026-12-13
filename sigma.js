const crypto = require('node:crypto');

const DEFAULT_SIGMA_BASE_URL = (
  process.env.SIGMA_API_BASE_URL || 'https://painelplus.site/api/reseller-api/v1'
).replace(/\/$/, '');

class SigmaApiError extends Error {
  constructor(message, { status, code, errors, headers, body } = {}) {
    super(message);
    this.name = 'SigmaApiError';
    this.status = status || 0;
    this.code = code || null; // ip_not_allowed | insufficient_scope | permission_denied | panel_expired
    this.errors = errors || null;
    this.headers = headers || {};
    this.body = body || null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRateLimitHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return {};
  const toInt = (name) => {
    const raw = headers.get(name);
    if (raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  return {
    limit: toInt('x-ratelimit-limit'),
    remaining: toInt('x-ratelimit-remaining'),
    reset: toInt('x-ratelimit-reset'),
    retryAfter: toInt('retry-after'),
  };
}

function extractHostFromUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const parsed = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

/**
 * Cliente da Sigma Reseller API v1.0.0.
 * - Autenticação via `Authorization: Bearer <SIGMA_API_TOKEN>` (variável de ambiente no servidor ou token da revenda).
 * - Preserva status HTTP e cabeçalhos X-RateLimit-* / Retry-After (120 req/min por usuário/tenant).
 * - Honra Retry-After em HTTP 429 apenas em leituras (GET); nunca repete mutações (POST/PUT/DELETE) automaticamente.
 * - Não acessa rotas `/me/webhooks*` (exclusivas de sessão do painel).
 */
function createSigmaClient({
  token = process.env.SIGMA_API_TOKEN,
  baseUrl = DEFAULT_SIGMA_BASE_URL,
  timeoutMs = 15000,
  maxGetRetries = 2,
} = {}) {
  const cleanBase = String(baseUrl || DEFAULT_SIGMA_BASE_URL).replace(/\/$/, '');
  const bearer = String(token || '').trim();

  async function request(method, routePath, { query, body } = {}) {
    if (!bearer) {
      throw new SigmaApiError('SIGMA_API_TOKEN não configurado no servidor.', { status: 401 });
    }

    const upperMethod = String(method || 'GET').toUpperCase();
    const isSafeRead = upperMethod === 'GET';
    const maxAttempts = isSafeRead ? maxGetRetries + 1 : 1;

    const url = new URL(`${cleanBase}${routePath.startsWith('/') ? routePath : `/${routePath}`}`);
    if (query && typeof query === 'object') {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(url.toString(), {
          method: upperMethod,
          headers: {
            Authorization: `Bearer ${bearer}`,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        const rateLimit = extractRateLimitHeaders(res.headers);
        const text = await res.text();
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }

        if (res.ok) {
          return {
            status: res.status,
            headers: rateLimit,
            data: json?.data !== undefined ? json.data : json,
            meta: json?.meta || json?.pagination || null,
            raw: json,
          };
        }

        // Em 429, honra Retry-After (ou backoff limitado com jitter se ausente) apenas para GET seguro
        if (res.status === 429 && isSafeRead && attempt < maxAttempts) {
          const waitSec =
            rateLimit.retryAfter !== null && rateLimit.retryAfter > 0
              ? Math.min(rateLimit.retryAfter, 30)
              : Math.min(2 ** attempt, 8);
          const jitterMs = Math.floor(Math.random() * 400);
          await sleep(waitSec * 1000 + jitterMs);
          continue;
        }

        const errMessage =
          json?.message ||
          (res.status === 401
            ? 'Token da API Sigma ausente ou inválido.'
            : res.status === 402
              ? 'Integração Reseller API vencida ou créditos insuficientes.'
              : res.status === 403
                ? 'Acesso negado pelo escopo, IP ou permissão da conta.'
                : `Sigma API retornou HTTP ${res.status}`);

        throw new SigmaApiError(errMessage, {
          status: res.status,
          code: json?.error || null,
          errors: json?.errors || null,
          headers: rateLimit,
          body: json,
        });
      } catch (err) {
        if (err instanceof SigmaApiError) throw err;
        if (isSafeRead && attempt < maxAttempts) {
          await sleep(800 * attempt + Math.floor(Math.random() * 400));
          continue;
        }
        throw new SigmaApiError(
          err.name === 'AbortError' ? 'Timeout ao conectar na API Sigma.' : err.message,
          { status: 504 }
        );
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async function paginateAll(routePath, query = {}, maxPages = 20) {
    const items = [];
    let page = 1;
    let lastPage = 1;

    while (page <= lastPage && page <= maxPages) {
      const res = await request('GET', routePath, {
        query: { ...query, page, per_page: query.per_page || 100 },
      });
      const batch = Array.isArray(res.data) ? res.data : [];
      items.push(...batch);

      lastPage = Number(res.meta?.last_page || 1);
      if (page >= lastPage || batch.length === 0) break;

      if (res.headers.remaining !== null && res.headers.remaining <= 10) {
        await sleep(1200);
      }
      page++;
    }

    return items;
  }

  return {
    request,

    // GET /me (x-required-scope: me.read)
    getMe() {
      return request('GET', '/me');
    },

    // GET /servers (x-required-scope: servers.read)
    listServers(query = {}) {
      return paginateAll('/servers', query);
    },

    // GET /packages (x-required-scope: packages.read)
    listPackages(query = {}) {
      return paginateAll('/packages', query);
    },

    // GET /me/dns (x-required-scope: me.dns.read)
    getOwnDns() {
      return request('GET', '/me/dns');
    },

    // GET /customers (x-required-scope: customers.read)
    listCustomers(query = {}) {
      return request('GET', '/customers', { query });
    },

    listAllActiveCustomers() {
      return paginateAll('/customers', { status: 'ACTIVE', is_trial: 'NO', per_page: 100 });
    },

    listAllCustomers(query = {}) {
      return paginateAll('/customers', { per_page: 100, ...query });
    },

    // GET /customers/by-username/{username} (x-required-scope: customers.read)
    async findCustomerByUsername(username) {
      const clean = String(username || '').trim();
      if (!clean) return null;
      try {
        const res = await request('GET', `/customers/by-username/${encodeURIComponent(clean)}`);
        return res.data || null;
      } catch (err) {
        if (err.status === 404) return null;
        if (err.status === 409) {
          const listRes = await request('GET', '/customers', {
            query: { username: clean, per_page: 25 },
          });
          const rows = Array.isArray(listRes.data) ? listRes.data : [];
          return (
            rows.find((c) => String(c.username || '').toLowerCase() === clean.toLowerCase()) ||
            rows[0] ||
            null
          );
        }
        throw err;
      }
    },

    // GET /customers/{customer} (x-required-scope: customers.read)
    getCustomer(customerId) {
      return request('GET', `/customers/${encodeURIComponent(customerId)}`);
    },

    // POST /customers (x-required-scope: customers.create)
    createCustomer(payload) {
      return request('POST', '/customers', { body: payload });
    },

    // PUT /customers/{customer} (x-required-scope: customers.update)
    updateCustomer(customerId, payload) {
      return request('PUT', `/customers/${encodeURIComponent(customerId)}`, { body: payload });
    },

    // POST /customers/{customer}/renew (x-required-scope: customers.renew)
    renewCustomer(customerId, { package_id, connections } = {}) {
      const body = {};
      if (package_id) body.package_id = package_id;
      if (connections !== undefined && connections !== null) body.connections = Number(connections);
      return request('POST', `/customers/${encodeURIComponent(customerId)}/renew`, {
        body: Object.keys(body).length ? body : undefined,
      });
    },

    // PUT /customers/{customer}/connections (x-required-scope: customers.change-connections)
    changeConnections(customerId, connections) {
      return request('PUT', `/customers/${encodeURIComponent(customerId)}/connections`, {
        body: { connections: Number(connections) },
      });
    },

    // POST /customers/{customer}/courtesy-days (x-required-scope: customers.courtesy-days)
    addCourtesyDays(customerId, days) {
      return request('POST', `/customers/${encodeURIComponent(customerId)}/courtesy-days`, {
        body: { days: Number(days) },
      });
    },

    // POST /customers/{customer}/resync (x-required-scope: customers.resync)
    resyncCustomer(customerId) {
      return request('POST', `/customers/${encodeURIComponent(customerId)}/resync`);
    },

    // GET /reports/customers-count (x-required-scope: reports.customers-count)
    getCustomersCount() {
      return request('GET', '/reports/customers-count');
    },
  };
}

/**
 * Seleciona automaticamente o pacote de teste (`is_trial === 'YES'`) e pacotes pagos (`is_trial === 'NO'`)
 * a partir do catálogo real retornado por `GET /servers` e `GET /packages`.
 */
function pickTrialPackage(packages, serverId = null, preferredPackageId = null) {
  const active = (packages || []).filter(
    (p) => String(p.status || 'ACTIVE').toUpperCase() === 'ACTIVE' && String(p.is_trial || '').toUpperCase() === 'YES'
  );
  if (preferredPackageId) {
    const exact = active.find((p) => String(p.id) === String(preferredPackageId));
    if (exact) return exact;
  }
  const byServer = serverId ? active.filter((p) => String(p.server_id) === String(serverId)) : active;
  const pool = byServer.length ? byServer : active;
  if (!pool.length) return null;

  // Prioriza pacote de 1h (ou menor duração) se houver vários pacotes de teste
  const oneHour = pool.find(
    (p) => Number(p.duration) === 1 && /hour|hora|h/i.test(String(p.duration_in || ''))
  );
  return oneHour || pool[0];
}

function packageMatchesMonths(pkg, months) {
  const dur = Number(pkg.duration || 0);
  const unit = String(pkg.duration_in || '').toLowerCase();
  if (/month|mes/i.test(unit)) return dur === months;
  if (/day|dia/i.test(unit)) {
    const approx = Math.round(dur / 30);
    return approx === months || (months === 12 && dur >= 360 && dur <= 366);
  }
  if (/year|ano/i.test(unit)) return dur * 12 === months;
  return false;
}

function pickPaidPackage(packages, serverId, months = 1, preferredMap = {}) {
  const m = Number(months) || 1;
  const active = (packages || []).filter(
    (p) =>
      String(p.status || 'ACTIVE').toUpperCase() === 'ACTIVE' &&
      String(p.is_trial || 'NO').toUpperCase() !== 'YES' &&
      (!serverId || String(p.server_id) === String(serverId))
  );
  if (!active.length) return null;

  const preferredId = preferredMap?.[m] || preferredMap?.[String(m)];
  if (preferredId) {
    const exact = active.find((p) => String(p.id) === String(preferredId));
    if (exact) return exact;
  }

  const byDuration = active.filter((p) => packageMatchesMonths(p, m));
  if (byDuration.length) {
    // Prefere pacote completo (com adulto ou padrão) quando houver opção
    return byDuration.find((p) => p.is_adult) || byDuration[0];
  }

  const labelHints = {
    1: /mensal|1\s*m[eê]s|30\s*dias/i,
    3: /trimestral|3\s*meses|90\s*dias/i,
    6: /semestral|6\s*meses|180\s*dias/i,
    12: /anual|12\s*meses|365\s*dias/i,
  };
  if (labelHints[m]) {
    const byName = active.find((p) => labelHints[m].test(String(p.name || '')));
    if (byName) return byName;
  }

  return m === 1 ? active[0] : null;
}

/**
 * Verificação HMAC-SHA256 de webhooks enviados pelo Sigma (`X-Sigma-Signature: t=<unix>,v1=<hex>`).
 * rawBody DEVE ser o Buffer exato da requisição (`express.raw({ type: 'application/json' })`).
 */
function verifySigmaWebhook(
  rawBody,
  signatureHeader,
  secret = process.env.SIGMA_WEBHOOK_SECRET,
  toleranceSeconds = 300
) {
  if (!secret || !rawBody) return false;
  const fields = {};
  for (const pair of String(signatureHeader ?? '').split(',')) {
    const index = pair.indexOf('=');
    if (index > 0) fields[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
  const timestamp = fields.t ?? '';
  const signature = fields.v1 ?? '';
  if (!/^\d+$/.test(timestamp) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > toleranceSeconds) return false;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

module.exports = {
  DEFAULT_SIGMA_BASE_URL,
  SigmaApiError,
  createSigmaClient,
  extractHostFromUrl,
  pickTrialPackage,
  pickPaidPackage,
  verifySigmaWebhook,
};
