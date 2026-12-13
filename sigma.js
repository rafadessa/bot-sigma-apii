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

/**
 * Cliente oficial da Sigma Reseller API v1.
 * - Preserva status HTTP e headers de rate limit (120 req/min por usuário/tenant)
 * - Respeita Retry-After em respostas 429
 * - Faz retry com backoff + jitter APENAS em leituras (GET); nunca repete mutações automaticamente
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

        // Em 429, respeita Retry-After (ou backoff com jitter se ausente) apenas para GET seguro
        if (res.status === 429 && isSafeRead && attempt < maxAttempts) {
          const waitSec =
            rateLimit.retryAfter !== null && rateLimit.retryAfter > 0
              ? rateLimit.retryAfter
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
              ? 'Assinatura da Reseller API vencida ou créditos insuficientes.'
              : res.status === 403
                ? 'Acesso negado pelo token ou permissões da conta.'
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

  // Pagina coleções (suporta `meta` e `pagination` conforme OpenAPI) respeitando o rate limit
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

      // Pacing leve quando a cota restante estiver baixa
      if (res.headers.remaining !== null && res.headers.remaining <= 10) {
        await sleep(1200);
      }
      page++;
    }

    return items;
  }

  return {
    request,

    // GET /me (scope: me.read)
    getMe() {
      return request('GET', '/me');
    },

    // GET /servers (scope: servers.read)
    listServers(query = {}) {
      return paginateAll('/servers', query);
    },

    // GET /packages (scope: packages.read)
    listPackages(query = {}) {
      return paginateAll('/packages', query);
    },

    // GET /me/dns (scope: me.dns.read)
    getOwnDns() {
      return request('GET', '/me/dns');
    },

    // GET /customers (scope: customers.read)
    listCustomers(query = {}) {
      return request('GET', '/customers', { query });
    },

    listAllActiveCustomers() {
      return paginateAll('/customers', { status: 'ACTIVE', is_trial: 'NO', per_page: 100 });
    },

    // GET /customers/by-username/{username} (scope: customers.read)
    async findCustomerByUsername(username) {
      const clean = String(username || '').trim();
      if (!clean) return null;
      try {
        const res = await request('GET', `/customers/by-username/${encodeURIComponent(clean)}`);
        return res.data || null;
      } catch (err) {
        if (err.status === 404) return null;
        // 409 = mais de um cliente com o mesmo username -> busca na listagem conforme contrato
        if (err.status === 409) {
          const listRes = await request('GET', '/customers', {
            query: { username: clean, per_page: 25 },
          });
          const rows = Array.isArray(listRes.data) ? listRes.data : [];
          return rows.find((c) => String(c.username || '').toLowerCase() === clean.toLowerCase()) || rows[0] || null;
        }
        throw err;
      }
    },

    // GET /customers/{customer} (scope: customers.read)
    getCustomer(customerId) {
      return request('GET', `/customers/${encodeURIComponent(customerId)}`);
    },

    // POST /customers (scope: customers.create)
    createCustomer(payload) {
      return request('POST', '/customers', { body: payload });
    },

    // PUT /customers/{customer} (scope: customers.update)
    updateCustomer(customerId, payload) {
      return request('PUT', `/customers/${encodeURIComponent(customerId)}`, { body: payload });
    },

    // POST /customers/{customer}/renew (scope: customers.renew)
    renewCustomer(customerId, { package_id, connections } = {}) {
      const body = {};
      if (package_id) body.package_id = package_id;
      if (connections !== undefined && connections !== null) body.connections = Number(connections);
      return request('POST', `/customers/${encodeURIComponent(customerId)}/renew`, {
        body: Object.keys(body).length ? body : undefined,
      });
    },

    // PUT /customers/{customer}/connections (scope: customers.change-connections)
    changeConnections(customerId, connections) {
      return request('PUT', `/customers/${encodeURIComponent(customerId)}/connections`, {
        body: { connections: Number(connections) },
      });
    },

    // POST /customers/{customer}/courtesy-days (scope: customers.courtesy-days)
    addCourtesyDays(customerId, days) {
      return request('POST', `/customers/${encodeURIComponent(customerId)}/courtesy-days`, {
        body: { days: Number(days) },
      });
    },

    // POST /customers/{customer}/resync (scope: customers.resync)
    resyncCustomer(customerId) {
      return request('POST', `/customers/${encodeURIComponent(customerId)}/resync`);
    },

    // GET /reports/customers-count (scope: reports.customers-count)
    getCustomersCount() {
      return request('GET', '/reports/customers-count');
    },
  };
}

/**
 * Verificação HMAC-SHA256 de webhooks recebidos do Sigma (X-Sigma-Signature: t=...,v1=...).
 * Passe o Buffer bruto da rota (`express.raw({ type: 'application/json' })`).
 */
function verifySigmaWebhook(rawBody, signatureHeader, secret = process.env.SIGMA_WEBHOOK_SECRET, toleranceSeconds = 300) {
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
  verifySigmaWebhook,
};