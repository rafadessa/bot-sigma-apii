const { chromium } = require('playwright');
const https = require('https');
const http = require('http');

let isClouddyBusy = false;

const incomingClouddyEmails = new Map();

function normalizeEmailAddress(raw) {
  const str = String(raw || '').trim().toLowerCase();
  const angleMatch = str.match(/<([^>]+)>/);
  return (angleMatch ? angleMatch[1] : str).trim();
}

function decodeQuotedPrintableUtf8(input) {
  const unfolded = String(input || '').replace(/=\r?\n/g, '');
  return unfolded.replace(/(?:=[0-9A-Fa-f]{2})+/g, (seq) => {
    try {
      const hexPairs = seq.match(/[0-9A-Fa-f]{2}/g) || [];
      const bytes = hexPairs.map((h) => parseInt(h, 16));
      return Buffer.from(bytes).toString('utf8');
    } catch {
      return seq;
    }
  });
}

function decodeMimeContent(rawInput) {
  const raw = String(rawInput || '');
  let decoded = decodeQuotedPrintableUtf8(raw);

  const b64Chunks = raw.match(/(?:[A-Za-z0-9+/]{40,}\r?\n?){2,}/g) || [];
  for (const chunk of b64Chunks) {
    try {
      const clean = chunk.replace(/\s+/g, '');
      const text = Buffer.from(clean, 'base64').toString('utf8');
      if (text) {
        decoded += `\n${text}`;
      }
    } catch {}
  }

  return decoded;
}

// Separa cabeçalhos SMTP do corpo real do e-mail para nunca confundir Message-ID/boundary com o código
function parseEmailParts({ raw = '', text = '', html = '' }) {
  const rawStr = String(raw || '');
  const headerSplitMatch = rawStr.match(/\r?\n\r?\n/);
  const headerPart = headerSplitMatch ? rawStr.slice(0, headerSplitMatch.index) : '';
  const rawBody = headerSplitMatch ? rawStr.slice(headerSplitMatch.index + headerSplitMatch[0].length) : rawStr;

  // Coleta boundaries MIME e hashes hexadecimais dos cabeçalhos SMTP para ignorá-los na busca do código
  const boundaries = new Set();
  const bMatches = rawStr.matchAll(/boundary="?([^"\r\n;]+)"?/gi);
  for (const m of bMatches) {
    if (m[1]) boundaries.add(m[1].trim().toLowerCase());
  }

  const headerTokens = new Set();
  const hMatches = headerPart.matchAll(/\b[a-f0-9]{16,64}\b/gi);
  for (const m of hMatches) {
    headerTokens.add(m[0].toLowerCase());
  }
  for (const b of boundaries) {
    const bHex = b.match(/[a-f0-9]{16,64}/gi) || [];
    for (const h of bHex) headerTokens.add(h.toLowerCase());
  }

  // Remove linhas de boundary e cabeçalhos internos de partes MIME do rawBody
  const cleanRawBody = rawBody
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      if (trimmed.startsWith('--')) {
        const lower = trimmed.toLowerCase();
        for (const b of boundaries) {
          if (lower.includes(b)) return false;
        }
        if (/^--[=_a-z0-9.-]{12,}--?$/i.test(trimmed)) return false;
      }
      if (/^(Content-Type|Content-Transfer-Encoding|Content-Disposition|Content-ID|MIME-Version)\s*:/i.test(trimmed)) {
        return false;
      }
      if (/^\s*charset=/i.test(trimmed)) return false;
      return true;
    })
    .join('\n');

  const bodySource = [String(text || ''), String(html || ''), cleanRawBody]
    .filter((part) => part && part.trim())
    .join('\n');

  const decodedBody = decodeMimeContent(bodySource);

  const cleanBodyText = decodedBody
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|td|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

  return { decodedBody, cleanBodyText, headerTokens };
}

// Extrai link direto de confirmação do Clouddy, se vier no corpo do e-mail
function extractClouddyConfirmUrl(decodedBody, code = '') {
  const normalized = String(decodedBody || '').replace(/&amp;/gi, '&');
  const urls = normalized.match(/https?:\/\/[^\s"'<>)\]]+/gi) || [];
  const clouddyUrls = urls
    .map((u) => u.replace(/[.,;!?]+$/, ''))
    .filter((u) => /clouddy\./i.test(u));

  if (code) {
    const withCode = clouddyUrls.find((u) => u.toLowerCase().includes(code.toLowerCase()));
    if (withCode) return withCode;
  }

  const confirmLink = clouddyUrls.find((u) =>
    /(confirm|verify|activat|validat|token|code|registration)/i.test(u)
  );
  return confirmLink || null;
}

// Extrai a senha gerada pelo Clouddy no corpo limpo do e-mail de cadastro
function extractClouddyPassword(cleanBodyText) {
  const patterns = [
    /(?:your\s+)?password\s*[:=\-]\s*([^\s<>"'\r\n]{4,64})/i,
    /(?:sua\s+)?senha\s*[:=\-]\s*([^\s<>"'\r\n]{4,64})/i,
    /(?:ваш\s+)?пароль\s*[:=\-]\s*([^\s<>"'\r\n]{4,64})/i,
    /pass(?:word)?\s+(?:is|é)\s*[:=\-]?\s*([^\s<>"'\r\n]{4,64})/i,
  ];

  const ignoredWords = new Set(['is', 'your', 'sua', 'reset', 'recovery', 'change', 'forgot', 'link', 'email', 'e-mail']);

  for (const re of patterns) {
    const m = String(cleanBodyText || '').match(re);
    if (m && m[1]) {
      const candidate = m[1].replace(/[.,;!?]+$/, '').trim();
      if (
        candidate.length >= 4 &&
        !ignoredWords.has(candidate.toLowerCase()) &&
        !/^https?:\/\//i.test(candidate)
      ) {
        return candidate;
      }
    }
  }
  return null;
}

// Extrai o código de verificação REAL do corpo do e-mail (ignorando Message-ID, boundaries e senha)
function extractClouddyCode(cleanBodyText, headerTokens = new Set(), emailPassword = '') {
  const text = String(cleanBodyText || '');
  const ignoredWords = new Set([
    'is', 'your', 'sua', 'seu', 'to', 'the', 'email', 'e-mail', 'account', 'conta',
    'confirm', 'confirmation', 'verify', 'verification', 'password', 'senha',
    'here', 'below', 'link', 'not', 'for', 'use', 'enter', 'check', 'spam',
  ]);

  const isValidCandidate = (rawCand) => {
    const cand = String(rawCand || '').replace(/[.,;!?]+$/, '').trim();
    if (cand.length < 4 || cand.length > 64) return false;
    const lower = cand.toLowerCase();
    if (ignoredWords.has(lower)) return false;
    if (headerTokens.has(lower)) return false;
    if (emailPassword && lower === String(emailPassword).toLowerCase()) return false;
    if (/^https?:\/\//i.test(cand) || cand.includes('@')) return false;
    if (/^202[4-9]$/.test(cand)) return false;
    return true;
  };

  // 1. Busca exata pelo padrão oficial do Clouddy: rótulo de verificação seguido do hash de 32 caracteres (PT/EN/RU)
  const exactHexPatterns = [
    /(?:verification|confirmation|activation)\s+code\s*(?:is)?\s*[:=\-]?\s+([a-f0-9]{32})\b/gi,
    /c[óo]digo\s+(?:de\s+)?verifica[^:\r\n]{0,15}[:=\-]?\s+([a-f0-9]{32})\b/gi,
    /verific[^:\r\n]{0,25}[:=\-]\s+([a-f0-9]{32})\b/gi,
  ];

  for (const re of exactHexPatterns) {
    for (const m of text.matchAll(re)) {
      if (isValidCandidate(m[1])) {
        return m[1].trim();
      }
    }
  }

  // 2. Busca por rótulo explícito (aceitando múltiplas quebras de linha e outros formatos de código)
  const labeledPatterns = [
    /(?:verification|confirmation|activation)\s+code\s*(?:is)?\s*[:=\-]?\s+([A-Za-z0-9_-]{4,64})/gi,
    /c[óo]digo\s+(?:de\s+)?(?:verifica[çc][ãa]o|confirma[çc][ãa]o|ativa[çc][ãa]o)\s*(?:[ée])?\s*[:=\-]?\s+([A-Za-z0-9_-]{4,64})/gi,
    /(?:verificator|confirm\s*code|auth\s*code)\s*[:=\-]?\s+([A-Za-z0-9_-]{4,64})/gi,
    /(?:code|c[óo]digo|код(?:\s+подтверждения)?)\s*[:=\-]\s+([A-Za-z0-9_-]{4,64})/gi,
    /(?:code|c[óo]digo)\s+(?:is|[ée])\s*[:=\-]?\s+([A-Za-z0-9_-]{4,64})/gi,
  ];

  for (const re of labeledPatterns) {
    for (const m of text.matchAll(re)) {
      if (isValidCandidate(m[1])) {
        return m[1].replace(/[.,;!?]+$/, '').trim();
      }
    }
  }

  // 2. Fallback no corpo limpo: token hexadecimal de 32 chars (fora dos headers)
  for (const m of text.matchAll(/\b[a-f0-9]{32}\b/gi)) {
    if (isValidCandidate(m[0])) return m[0];
  }

  // 3. Fallback no corpo limpo: código numérico isolado de 4 a 10 dígitos
  for (const m of text.matchAll(/\b\d{4,10}\b/g)) {
    if (isValidCandidate(m[0])) return m[0];
  }

  // 4. Fallback final: token alfanumérico longo (20-40 chars) no corpo limpo
  for (const m of text.matchAll(/\b[A-Za-z0-9]{20,40}\b/g)) {
    if (isValidCandidate(m[0])) return m[0];
  }

  return null;
}

function registerIncomingClouddyEmail({ to, subject = '', raw = '', text = '', html = '' }) {
  const cleanTo = normalizeEmailAddress(to);
  if (!cleanTo) return { ok: false, reason: 'missing_to' };

  const { decodedBody, cleanBodyText, headerTokens } = parseEmailParts({ raw, text, html });
  const emailPassword = extractClouddyPassword(cleanBodyText);
  const code = extractClouddyCode(cleanBodyText, headerTokens, emailPassword || '');
  const confirmUrl = extractClouddyConfirmUrl(decodedBody, code || '');

  const bodyPreview = cleanBodyText
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);

  console.log(
    `📨 [CLOUDDY WORKER] E-mail recebido para: ${cleanTo} | Assunto: ${subject || '-'} | Código: ${code || 'NÃO ENCONTRADO'} | Senha no e-mail: ${emailPassword ? 'ENCONTRADA' : 'NÃO VEIO'} | Link: ${confirmUrl || 'NÃO ENCONTRADO'}`
  );
  if (bodyPreview) {
    console.log(`📄 [CLOUDDY EMAIL CORPO LIMPO]: ${bodyPreview}`);
  }

  if (code || confirmUrl || emailPassword) {
    incomingClouddyEmails.set(cleanTo, {
      code: code || null,
      confirmUrl: confirmUrl || null,
      password: emailPassword || null,
      receivedAt: Date.now(),
    });
    setTimeout(() => incomingClouddyEmails.delete(cleanTo), 15 * 60 * 1000);
    return { ok: true, to: cleanTo, code, confirmUrl, hasPassword: Boolean(emailPassword) };
  }

  return { ok: false, reason: 'code_not_found' };
}

async function waitForCloudflareVerificationData(emailAddress, timeoutMs = 90000) {
  const key = normalizeEmailAddress(emailAddress);
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const entry = incomingClouddyEmails.get(key);
    if (entry?.code || entry?.confirmUrl) {
      incomingClouddyEmails.delete(key);
      return entry;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

async function solveTurnstileWith2Captcha(siteKey, pageUrl, apiKey) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({
      key: apiKey,
      method: 'turnstile',
      sitekey: siteKey,
      pageurl: pageUrl,
      json: 1,
    });

    const req = https.request(
      {
        hostname: '2captcha.com',
        path: '/in.php',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const resp = JSON.parse(data);
            if (resp.status !== 1) {
              return reject(new Error(`Erro ao enviar para 2Captcha: ${resp.request}`));
            }
            const taskId = resp.request;
            console.log(`🧩 [2CAPTCHA] Task criada ID: ${taskId}. Aguardando resolução...`);

            let attempts = 0;
            const interval = setInterval(() => {
              attempts++;
              if (attempts > 40) {
                clearInterval(interval);
                return reject(new Error('Timeout aguardando 2Captcha resolver o Turnstile.'));
              }

              https.get(
                `https://2captcha.com/res.php?key=${apiKey}&action=get&id=${taskId}&json=1`,
                (resRes) => {
                  let resData = '';
                  resRes.on('data', (chunk) => (resData += chunk));
                  resRes.on('end', () => {
                    try {
                      const resJson = JSON.parse(resData);
                      if (resJson.status === 1) {
                        clearInterval(interval);
                        console.log('✅ [2CAPTCHA] Turnstile resolvido com sucesso!');
                        resolve(resJson.request);
                      } else if (resJson.request !== 'CAPCHA_NOT_READY') {
                        clearInterval(interval);
                        reject(new Error(`Erro do 2Captcha: ${resJson.request}`));
                      }
                    } catch {}
                  });
                }
              ).on('error', () => {});
            }, 5000);
          } catch (e) {
            reject(e);
          }
        });
      }
    );

    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

async function detectAndInjectTurnstile(page, twoCaptchaKey, fallbackSiteKey = '0x4AAAAAAB1YQXL0j-m3w7c3') {
  const siteKey = await page
    .evaluate(() => {
      const el = document.querySelector('[data-sitekey]');
      return el ? el.getAttribute('data-sitekey') : '';
    })
    .catch(() => '');

  const hasTurnstileField = await page
    .evaluate(() => {
      return Boolean(
        document.querySelector('[data-sitekey], [name="cf-turnstile-response"], .cf-turnstile, iframe[src*="turnstile"]')
      );
    })
    .catch(() => false);

  if (!siteKey && !hasTurnstileField) {
    return false;
  }

  const effectiveSiteKey = siteKey || fallbackSiteKey;
  const currentUrl = page.url();
  console.log(`🧩 [CLOUDDY TURNSTILE] Resolvendo Turnstile em ${currentUrl} (sitekey: ${effectiveSiteKey})...`);
  const captchaToken = await solveTurnstileWith2Captcha(effectiveSiteKey, currentUrl, twoCaptchaKey);

  await page.evaluate((token) => {
    const inputs = document.querySelectorAll('[name="cf-turnstile-response"], [name="g-recaptcha-response"]');
    inputs.forEach((input) => {
      input.value = token;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    if (inputs.length === 0) {
      const form = document.querySelector('form');
      if (form) {
        const hidden = document.createElement('input');
        hidden.type = 'hidden';
        hidden.name = 'cf-turnstile-response';
        hidden.value = token;
        form.appendChild(hidden);
      }
    }
    if (typeof ___grecaptcha_cfg !== 'undefined') {
      try {
        Object.values(___grecaptcha_cfg.clients || {}).forEach((client) => {
          Object.values(client || {}).forEach((item) => {
            if (item && item.callback) item.callback(token);
          });
        });
      } catch {}
    }
  }, captchaToken);

  console.log('💉 [CLOUDDY TURNSTILE] Token injetado com sucesso.');
  await page.waitForTimeout(1500);
  return true;
}

async function getPageAlerts(page) {
  return page
    .evaluate(() => {
      const nodes = document.querySelectorAll('.alert, .alert-danger, .alert-warning, .invalid-feedback, .form-error-message, .error, [role="alert"]');
      return Array.from(nodes)
        .map((n) => String(n.innerText || n.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    })
    .catch(() => []);
}

async function isAuthPage(page) {
  const url = page.url().toLowerCase();
  if (/\/auth\/(login|registration|reset|confirm)/i.test(url)) return true;
  const hasLoginForm = await page
    .evaluate(() => {
      const email = document.querySelector('#form_email, input[type="email"]');
      const pass = document.querySelector('input[type="password"]');
      return Boolean(email && pass);
    })
    .catch(() => false);
  return hasLoginForm;
}

// Clica no botão real do formulário (nunca nos botões ocultos de idioma <button name="locale" class="dropdown-item">)
async function clickFormSubmitButton(page, selectors, label = 'SUBMIT') {
  for (const selector of selectors) {
    const loc = page.locator(selector);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const candidate = loc.nth(i);
      const visible = await candidate.isVisible().catch(() => false);
      if (!visible) continue;

      const isLocaleBtn = await candidate
        .evaluate((el) => {
          return (
            el.getAttribute('name') === 'locale' ||
            el.classList.contains('dropdown-item') ||
            Boolean(el.closest('.dropdown-menu, nav, header'))
          );
        })
        .catch(() => false);

      if (isLocaleBtn) continue;

      const btnText = (await candidate.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      console.log(`🖱️ [CLOUDDY ${label}] Clicando no botão: "${btnText || selector}"`);
      await candidate.scrollIntoViewIfNeeded().catch(() => {});
      await candidate.click({ force: true });
      return true;
    }
  }
  throw new Error(`Botão de ação (${label}) não encontrado ou invisível na página ${page.url()}`);
}

// Baixa a lista M3U direto do servidor para validar se o usuário/senha está ativo e permitir upload em #form_m3u se o Clouddy recusar o link
function fetchM3uPlaylist(targetUrl, maxRedirects = 3) {
  return new Promise((resolve) => {
    try {
      const lib = /^https:/i.test(targetUrl) ? https : http;
      const req = lib.get(
        targetUrl,
        {
          headers: { 'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20' },
          timeout: 15000,
        },
        (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && maxRedirects > 0) {
            res.resume();
            const nextUrl = new URL(res.headers.location, targetUrl).toString();
            return resolve(fetchM3uPlaylist(nextUrl, maxRedirects - 1));
          }
          const chunks = [];
          let totalBytes = 0;
          const MAX_BYTES = 15 * 1024 * 1024; // 15MB
          res.on('data', (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes <= MAX_BYTES) chunks.push(chunk);
          });
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            const head = buf.slice(0, 200).toString('utf8');
            const isM3u = /#EXTM3U/i.test(head);
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300 && isM3u,
              status: res.statusCode,
              isM3u,
              size: buf.length,
              head: head.replace(/\s+/g, ' ').trim().slice(0, 120),
              buffer: isM3u ? buf : null,
            });
          });
        }
      );
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, status: 0, isM3u: false, size: 0, head: 'timeout', buffer: null });
      });
      req.on('error', (err) => {
        resolve({ ok: false, status: 0, isM3u: false, size: 0, head: err.message, buffer: null });
      });
    } catch (err) {
      resolve({ ok: false, status: 0, isM3u: false, size: 0, head: err.message, buffer: null });
    }
  });
}

async function addPlaylistToClouddy({
  playlistName = 'TV Online',
  m3uUrl = '',
  xtreamUser = '',
  xtreamPass = '',
}) {
  const emailDomain = String(process.env.CLOUDDY_EMAIL_DOMAIN || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();

  const twoCaptchaKey = String(process.env.TWOCAPTCHA_API_KEY || '').trim();

  console.log(
    `☁️ [CLOUDDY 1/5] Iniciando | Domínio: ${emailDomain || 'NÃO CONFIGURADO'} | 2Captcha: ${twoCaptchaKey ? 'CONFIGURADO' : 'AUSENTE'}`
  );

  if (!emailDomain) {
    return { ok: false, error: 'Variável CLOUDDY_EMAIL_DOMAIN não configurada no EasyPanel.' };
  }
  if (!twoCaptchaKey) {
    return { ok: false, error: 'Variável TWOCAPTCHA_API_KEY não configurada no EasyPanel.' };
  }

  let rawHost = String(m3uUrl || '').trim();
  let parsedUser = String(xtreamUser || '').trim();
  let parsedPass = String(xtreamPass || '').trim();

  // Se m3uUrl vier como URL completa com username/password (ex: http://bm14.org/get.php?username=...&password=...), extrai credenciais e host
  if (rawHost) {
    try {
      const withProto = /^https?:\/\//i.test(rawHost) || /^xc:\/\//i.test(rawHost) ? rawHost : `http://${rawHost}`;
      const uObj = new URL(withProto.replace(/^xc:\/\//i, 'http://'));
      if (!parsedUser) parsedUser = uObj.searchParams.get('username') || uObj.searchParams.get('user') || '';
      if (!parsedPass) parsedPass = uObj.searchParams.get('password') || uObj.searchParams.get('pass') || '';
      rawHost = uObj.port ? `${uObj.hostname}:${uObj.port}` : uObj.hostname;
    } catch {
      rawHost = rawHost
        .replace(/^https?:\/\//i, '')
        .replace(/^xc:\/\//i, '')
        .replace(/\/.*$/, '')
        .trim();
    }
  }

  let tvListUrl = '';
  let vodListUrl = '';

  if (rawHost && parsedUser && parsedPass) {
    const cleanHostNoProto = rawHost
      .replace(/^https?:\/\//i, '')
      .replace(/^xc:\/\//i, '')
      .replace(/\/.*$/, '')
      .trim();
    const hostWithPort = cleanHostNoProto;
    const u = encodeURIComponent(parsedUser);
    const p = encodeURIComponent(parsedPass);
    tvListUrl = `xc://${u}:${p}@${hostWithPort}/streaming=mpegts`;
    vodListUrl = `xc://${u}:${p}@${hostWithPort}/`;
  } else if (rawHost) {
    const normalized = /^https?:\/\//i.test(rawHost) || /^xc:\/\//i.test(rawHost) ? rawHost : `http://${rawHost}`;
    tvListUrl = normalized;
    vodListUrl = normalized;
  }

  if (!tvListUrl) return { ok: false, error: 'URL da lista M3U/Xtream ausente.' };
  console.log(`🔗 [CLOUDDY URLS] TV: ${tvListUrl} | VOD: ${vodListUrl}`);
  if (isClouddyBusy) return { ok: false, error: 'Outra conta Clouddy está sendo criada agora. Tente em 30s.' };

  isClouddyBusy = true;
  let browser = null;

  try {
    const cleanUser =
      String(xtreamUser || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8) || Date.now().toString().slice(-6);
    const rand = Math.floor(100 + Math.random() * 900);
    const clouddyEmail = `tv${cleanUser}${rand}@${emailDomain}`;
    let clouddyPassword = `Tv@${Math.floor(100000 + Math.random() * 900000)}`;
    let passwordSource = 'generated';

    console.log(`📧 [CLOUDDY 2/5] E-mail gerado no seu domínio: ${clouddyEmail}`);

    browser = await chromium.launch({
      headless: false,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-blink-features=AutomationControlled',
        '--single-process',
      ],
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    });

    const page = await context.newPage();
    page.setDefaultTimeout(50000);

    const registrationUrl = 'https://console.clouddy.online/user/auth/registration';
    console.log(`🌐 [CLOUDDY 3/5] Acedendo a ${registrationUrl}...`);
    await page.goto(registrationUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(4000);

    // 1. Preenche e-mail e passwords (se o formulário de cadastro tiver campos de senha)
    console.log('✍️ [CLOUDDY 3.1/5] Preenchendo credenciais...');
    await page.fill('#form_email', clouddyEmail);
    const passInputs = page.locator('input[type="password"]');
    const passCount = await passInputs.count();
    console.log(`🔑 [CLOUDDY 3.1.1/5] Campos de senha no formulário de cadastro: ${passCount}`);
    for (let i = 0; i < passCount; i++) {
      await passInputs.nth(i).fill(clouddyPassword);
    }

    // 2. Resolve o Turnstile via 2Captcha e injeta o token
    console.log('🧩 [CLOUDDY 3.2/5] Solicitando resolução do Cloudflare Turnstile ao 2Captcha...');
    await detectAndInjectTurnstile(page, twoCaptchaKey);

    // 3. Clica na label do checkbox para abrir o modal de termos
    console.log('📜 [CLOUDDY 3.3/5] Abrindo modal de termos de serviço...');
    await page.click('label[for="form_acceptos"]');
    await page.waitForTimeout(2000);

    // 4. Aguarda o temporizador de 30s no modal
    console.log('⏳ [CLOUDDY 3.4/5] Aguardando o temporizador de 30s no modal...');
    const agreeModalBtn = page.locator('#form_acceptos-agree');
    await agreeModalBtn.waitFor({ state: 'visible', timeout: 40000 }).catch(() => {});

    for (let t = 0; t < 38; t++) {
      const isDisabled = await agreeModalBtn.isDisabled().catch(() => true);
      if (!isDisabled) break;
      await page.waitForTimeout(1000);
    }

    // 5. Clica em Concordo no modal
    console.log('✅ [CLOUDDY 3.5/5] Clicando em Concordo no modal...');
    await agreeModalBtn.click({ force: true }).catch(() => {});
    await page.waitForTimeout(2000);

    // 6. Clica no botão final "Registro"
    console.log('🚀 [CLOUDDY 3.6/5] Clicando no botão Registro...');
    await clickFormSubmitButton(
      page,
      [
        'button[type="submit"].btn-success.btn-block',
        'button.btn-success:not([name="locale"]):not(.dropdown-item)',
        'button[type="submit"]:not([name="locale"]):not(.dropdown-item)',
      ],
      'REGISTRO'
    );
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(3000);

    const regAlerts = await getPageAlerts(page);
    const postRegInputs = await page
      .evaluate(() =>
        Array.from(document.querySelectorAll('input:not([type="hidden"])'))
          .filter((el) => el.offsetParent !== null)
          .map((el) => ({ type: el.type || '', id: el.id || '', name: el.name || '', placeholder: el.placeholder || '' }))
      )
      .catch(() => []);
    console.log(
      `📍 [CLOUDDY 3.7/5] Pós-registro URL: ${page.url()} | Alertas: ${regAlerts.join(' | ') || 'nenhum'} | Inputs: ${JSON.stringify(postRegInputs)}`
    );

    // 7. Aguarda o e-mail de confirmação (código + senha real do e-mail + link)
    console.log(`⏳ [CLOUDDY 4/5] Aguardando confirmação por e-mail para ${clouddyEmail}...`);
    const verification = await waitForCloudflareVerificationData(clouddyEmail, 90000);
    if (!verification) {
      console.error(`❌ [CLOUDDY] E-mail de confirmação não chegou em 90s para ${clouddyEmail}.`);
      return {
        ok: false,
        error: 'E-mail de confirmação do Clouddy não chegou pelo Cloudflare Email Worker em 90s.',
      };
    }

    const { code: confirmationCode, confirmUrl, password: emailPassword } = verification;
    if (emailPassword) {
      clouddyPassword = emailPassword;
      passwordSource = 'email';
      console.log(`🔐 [CLOUDDY 4.2.1/5] Senha real extraída do e-mail do Clouddy! (substituindo senha gerada)`);
    }
    console.log(
      `🔑 [CLOUDDY 4.2/5] Dados obtidos | Código: ${confirmationCode || '-'} | Origem senha: ${passwordSource} | Link: ${confirmUrl || '-'}`
    );

    // 7.1 PRIORIDADE 1: Se a página atual (pós-registro) já exibe campo de código de confirmação, preenche e submete primeiro
    let confirmedActionDone = false;
    if (confirmationCode && !page.url().toLowerCase().includes('/auth/login')) {
      const codeSelectors = [
        '#form_verificator',
        'input[name="form[verificator]"]',
        'input[name*="verif" i]',
        'input[id*="verif" i]',
        'input[name*="code" i]',
        'input[id*="code" i]',
        'input[name*="token" i]',
        'input[id*="token" i]',
        'input[name*="confirm" i]',
        'input[id*="confirm" i]',
        'input[name*="hash" i]',
        'input[id*="hash" i]',
        'input[name*="key" i]',
        'input[id*="key" i]',
        'input[placeholder*="code" i]',
        'input[placeholder*="código" i]',
        'input[placeholder*="verifica" i]',
        'form input[type="text"]:not([name*="email" i]):not([id*="email" i])',
      ];

      let matchedCodeInput = null;
      for (const sel of codeSelectors) {
        const loc = page.locator(sel).first();
        if (await loc.isVisible().catch(() => false)) {
          matchedCodeInput = { loc, sel };
          break;
        }
      }

      if (matchedCodeInput) {
        console.log(`✍️ [CLOUDDY 4.4/5] Campo de código encontrado (${matchedCodeInput.sel}). Preenchendo e enviando...`);
        await matchedCodeInput.loc.fill(confirmationCode);
        await page.waitForTimeout(800);
        // Se a página de confirmação tiver Turnstile, resolve antes de enviar
        await detectAndInjectTurnstile(page, twoCaptchaKey);
        await clickFormSubmitButton(
          page,
          [
            'button[type="submit"].btn-success:not([name="locale"]):not(.dropdown-item)',
            'button.btn-success:not([name="locale"]):not(.dropdown-item)',
            'button:has-text("Verificar"):not(.dropdown-item)',
            'button:has-text("Verify"):not(.dropdown-item)',
            'button:has-text("Confirmar"):not(.dropdown-item)',
            'button:has-text("Confirm"):not(.dropdown-item)',
            'button:has-text("Ativar"):not(.dropdown-item)',
            'button:has-text("Enviar"):not(.dropdown-item)',
            'button[type="submit"]:not([name="locale"]):not(.dropdown-item)',
            'input[type="submit"]',
          ],
          'CONFIRMAR CÓDIGO'
        );
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        await page.waitForTimeout(3000);
        confirmedActionDone = true;
        const codeAlerts = await getPageAlerts(page);
        console.log(`📍 [CLOUDDY 4.4.1/5] Após enviar código | URL: ${page.url()} | Alertas: ${codeAlerts.join(' | ') || 'nenhum'}`);
      }
    }

    // 7.2 PRIORIDADE 2: Se não havia campo de código na página e o e-mail trouxe um link de confirmação, acessa diretamente
    if (!confirmedActionDone && confirmUrl) {
      console.log(`🔗 [CLOUDDY 4.3/5] Abrindo link de confirmação do e-mail: ${confirmUrl}`);
      await page.goto(confirmUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(3000);
      confirmedActionDone = true;
      const linkAlerts = await getPageAlerts(page);
      console.log(`📍 [CLOUDDY 4.3.1/5] Após abrir link | URL: ${page.url()} | Alertas: ${linkAlerts.join(' | ') || 'nenhum'}`);
    }

    // 7.3 FALLBACK: Se não havia link nem input de código visível, tenta a rota padrão de confirmação com o código
    if (!confirmedActionDone && confirmationCode) {
      const fallbackUrls = [
        `https://console.clouddy.online/user/auth/confirm/${confirmationCode}`,
        `https://console.clouddy.online/user/auth/registration/confirm/${confirmationCode}`,
      ];
      for (const fUrl of fallbackUrls) {
        console.log(`🔗 [CLOUDDY 4.4.2/5] Tentando rota de confirmação fallback: ${fUrl}`);
        const resp = await page.goto(fUrl, { waitUntil: 'domcontentloaded' }).catch(() => null);
        await page.waitForTimeout(2500);
        const status = resp ? resp.status() : 0;
        const fAlerts = await getPageAlerts(page);
        console.log(`📍 [CLOUDDY 4.4.2/5] Status: ${status} | URL: ${page.url()} | Alertas: ${fAlerts.join(' | ') || 'nenhum'}`);
        if (status >= 200 && status < 400 && !/404|not found/i.test(await page.title().catch(() => ''))) {
          confirmedActionDone = true;
          break;
        }
      }
    }

    // 8. VALIDAÇÃO REAL DE SESSÃO / LOGIN (NUNCA MAIS FALSO POSITIVO!)
    console.log('🔐 [CLOUDDY 4.5/5] Verificando autenticação real no painel...');
    await page.goto('https://console.clouddy.online/user/tv-playlist/edit', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(4000);

    if (await isAuthPage(page)) {
      console.log(`🔑 [CLOUDDY 4.6/5] Painel pediu login (${page.url()}). Fazendo login real (origem senha: ${passwordSource})...`);
      const loginUrl = 'https://console.clouddy.online/user/auth/login';
      if (!page.url().toLowerCase().includes('/auth/login')) {
        await page.goto(loginUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(3000);
      }

      const emailField = page.locator('#form_email, input[type="email"], input[name*="email" i]').first();
      const passField = page.locator('#form_password, input[type="password"]').first();

      await emailField.waitFor({ state: 'visible', timeout: 15000 });
      await emailField.fill(clouddyEmail);
      await passField.fill(clouddyPassword);

      await detectAndInjectTurnstile(page, twoCaptchaKey);

      await clickFormSubmitButton(
        page,
        [
          'button[type="submit"].btn-success:not([name="locale"]):not(.dropdown-item)',
          'button.btn-success:not([name="locale"]):not(.dropdown-item)',
          'button:has-text("Autorizar"):not(.dropdown-item)',
          'button:has-text("Authorize"):not(.dropdown-item)',
          'button:has-text("Login"):not(.dropdown-item)',
          'button[type="submit"]:not([name="locale"]):not(.dropdown-item)',
        ],
        'LOGIN'
      );
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(4000);

      const loginAlerts = await getPageAlerts(page);
      console.log(`📍 [CLOUDDY 4.7/5] Pós-login URL: ${page.url()} | Alertas: ${loginAlerts.join(' | ') || 'nenhum'}`);

      if (await isAuthPage(page)) {
        const reason = loginAlerts.join(' | ') || 'Conta permaneceu na tela de login após confirmação.';
        console.error(`❌ [CLOUDDY LOGIN FALHOU] ${clouddyEmail} -> ${reason}`);
        return {
          ok: false,
          error: `Conta Clouddy não pôde ser validada no login: ${reason}`,
        };
      }
      console.log(`✅ [CLOUDDY 4.8/5] Login validado com sucesso! Sessão autenticada em ${page.url()}`);
    } else {
      console.log(`✅ [CLOUDDY 4.8/5] Sessão já autenticada automaticamente em ${page.url()}`);
    }

    // 9. Função blindada para salvar playlist em TV e VOD (testa formatos de link aceitos pelo Clouddy e valida persistência)
    async function savePlaylistToPath(editUrl, listUrl, label) {
      console.log(`📺 [CLOUDDY 5/5] Acedendo a ${editUrl}...`);

      let lastPostResponse = null;
      const onResponse = async (resp) => {
        try {
          const req = resp.request();
          const method = req.method().toUpperCase();
          const rUrl = resp.url();
          const isAnalytics = /google-analytics\.com|googletagmanager\.com|doubleclick\.net/i.test(rUrl);
          if (!isAnalytics && method === 'POST') {
            const bodySnippet = await resp.text().catch(() => '');
            const hdrs = resp.headers();
            lastPostResponse = {
              method,
              url: rUrl,
              status: resp.status(),
              location: hdrs.location || '',
              body: bodySnippet.slice(0, 400),
            };
          }
        } catch {}
      };

      page.on('response', onResponse);

      try {
        if (!page.url().toLowerCase().startsWith(editUrl.toLowerCase())) {
          await page.goto(editUrl, { waitUntil: 'domcontentloaded' });
          await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
          await page.waitForTimeout(3000);
        } else {
          await page.waitForTimeout(1500);
        }

        if (await isAuthPage(page)) {
          throw new Error(`Sessão expirada ou não autenticada ao abrir ${editUrl} (redirecionado para ${page.url()}).`);
        }

        const editableFilter = ':not([type="file"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([name*="epg" i]):not([id*="epg" i])';

        const urlSelectors = [
          `#form_m3u_url${editableFilter}`,
          `#form_m3u_link${editableFilter}`,
          `#form_playlist_url${editableFilter}`,
          `#form_url${editableFilter}`,
          `#form_link${editableFilter}`,
          `input[name*="m3u" i]${editableFilter}`,
          `input[id*="m3u" i]${editableFilter}`,
          `input[name*="playlist" i]${editableFilter}`,
          `input[id*="playlist" i]${editableFilter}`,
          `input[name*="url" i]${editableFilter}`,
          `input[id*="url" i]${editableFilter}`,
          `input[name*="link" i]${editableFilter}`,
          `input[id*="link" i]${editableFilter}`,
          `input[type="url"]${editableFilter}`,
          `form input[type="text"]${editableFilter}:not([name*="name" i]):not([id*="name" i]):not([name*="email" i])`,
        ];

        let matchedUrl = null;
        for (const sel of urlSelectors) {
          const loc = page.locator(sel);
          const count = await loc.count().catch(() => 0);
          for (let i = 0; i < count; i++) {
            const candidate = loc.nth(i);
            if (!(await candidate.isVisible().catch(() => false))) continue;
            const isValidInput = await candidate
              .evaluate((el) => {
                const t = (el.getAttribute('type') || 'text').toLowerCase();
                return t !== 'file' && t !== 'hidden' && t !== 'checkbox' && t !== 'radio' && !el.disabled && !el.readOnly;
              })
              .catch(() => false);
            if (isValidInput) {
              matchedUrl = { loc: candidate, sel };
              break;
            }
          }
          if (matchedUrl) break;
        }

        if (!matchedUrl) {
          throw new Error(`Campo de URL da playlist (${label}) não encontrado na página ${page.url()}.`);
        }

        // Monta os formatos priorizando o link get.php M3U_PLUS (que funcionou no teste manual) + xc:// como fallback
        const candidateUrls = [];
        const rawInputList = String(m3uUrl || listUrl || '').trim();
        let uVal = String(xtreamUser || '').trim();
        let pVal = String(xtreamPass || '').trim();
        let hostVal = '';

        const xcMatch = String(listUrl || '').match(/^xc:\/\/([^:]+):([^@]+)@([^/]+)\/?(.*)$/i);
        if (xcMatch) {
          uVal = uVal || decodeURIComponent(xcMatch[1]);
          pVal = pVal || decodeURIComponent(xcMatch[2]);
          hostVal = xcMatch[3];
        } else if (rawInputList) {
          try {
            const parsed = new URL(/^https?:\/\//i.test(rawInputList) ? rawInputList : `http://${rawInputList}`);
            uVal = uVal || parsed.searchParams.get('username') || parsed.searchParams.get('user') || '';
            pVal = pVal || parsed.searchParams.get('password') || parsed.searchParams.get('pass') || '';
            hostVal = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
          } catch {
            hostVal = rawInputList.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
          }
        }

        let directM3uUrl = '';
        if (hostVal && uVal && pVal) {
          const cleanHost = hostVal.replace(/:\d+$/, '');
          const encU = encodeURIComponent(uVal);
          const encP = encodeURIComponent(pVal);
          directM3uUrl = `http://${cleanHost}/get.php?username=${encU}&password=${encP}&type=m3u_plus&output=ts`;
          candidateUrls.push(directM3uUrl);
          if (label === 'TV') {
            candidateUrls.push(`xc://${encU}:${encP}@${cleanHost}/streaming=mpegts`);
            candidateUrls.push(`xc://${encU}:${encP}@${cleanHost}/streaming=m3u8`);
          } else {
            candidateUrls.push(`xc://${encU}:${encP}@${cleanHost}/`);
          }
        } else if (listUrl) {
          directM3uUrl = /^https?:\/\//i.test(listUrl) ? listUrl : '';
          candidateUrls.push(listUrl);
        }

        // Pré-teste da lista M3U direto da VPS (diagnostica se o usuário de teste está realmente ativo e prepara fallback de upload)
        let m3uCheck = null;
        if (directM3uUrl) {
          m3uCheck = await fetchM3uPlaylist(directM3uUrl);
          console.log(
            `🧪 [CLOUDDY ${label} PRÉ-TESTE M3U] HTTP ${m3uCheck.status} | #EXTM3U: ${m3uCheck.isM3u} | Tamanho: ${m3uCheck.size} bytes | Início: ${m3uCheck.head}`
          );
        }

        const uniqueCandidates = [...new Set(candidateUrls)].filter(Boolean);
        let savedOk = false;
        let lastErrorMsg = '';

        for (let idx = 0; idx < uniqueCandidates.length; idx++) {
          const attemptUrl = uniqueCandidates[idx];
          console.log(`✍️ [CLOUDDY ${label} TENTATIVA ${idx + 1}/${uniqueCandidates.length}] Preenchendo: ${attemptUrl}`);

          await matchedUrl.loc.click({ force: true }).catch(() => {});
          await matchedUrl.loc.fill('');
          await matchedUrl.loc.fill(attemptUrl);
          await matchedUrl.loc.dispatchEvent('input').catch(() => {});
          await matchedUrl.loc.dispatchEvent('change').catch(() => {});
          await matchedUrl.loc.dispatchEvent('blur').catch(() => {});
          await page.waitForTimeout(500);

          await clickFormSubmitButton(
            page,
            [
              'form button[type="submit"]:not([name="locale"]):not(.dropdown-item)',
              'button[type="submit"].btn-success:not([name="locale"]):not(.dropdown-item)',
              'button.btn-success:not([name="locale"]):not(.dropdown-item)',
              'button:has-text("Salvar"):not(.dropdown-item)',
              'button:has-text("Save"):not(.dropdown-item)',
            ],
            `SALVAR ${label}`
          );

          await Promise.race([
            page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => null),
            page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => null),
            page.waitForTimeout(3500),
          ]);
          await page.waitForTimeout(1000);

          const postErrors = await page
            .evaluate(() => {
              return Array.from(
                document.querySelectorAll('.alert-danger, .form-error-message, .invalid-feedback')
              )
                .map((n) => String(n.innerText || n.textContent || '').replace(/\\s+/g, ' ').trim())
                .filter((t) => t && !/xtreamcodes/i.test(t));
            })
            .catch(() => []);

          // Recarrega a página para confirmar se o link ficou realmente gravado no Clouddy
          await page.goto(editUrl, { waitUntil: 'domcontentloaded' });
          await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
          await page.waitForTimeout(1500);

          const persistedVal = await page
            .evaluate(() => {
              const candidates = Array.from(
                document.querySelectorAll('input[type="text"], input[type="url"], input:not([type]), textarea')
              ).filter((el) => el.offsetParent !== null && !/epg/i.test(el.name || '') && !/epg/i.test(el.id || ''));
              for (const el of candidates) {
                if (el.value && el.value.trim()) return el.value.trim();
              }
              return '';
            })
            .catch(() => '');

          const netInfo = lastPostResponse
            ? `${lastPostResponse.method} ${lastPostResponse.url} -> HTTP ${lastPostResponse.status}`
            : 'sem POST';

          console.log(
            `📌 [CLOUDDY ${label} VERIFICAÇÃO] Persistido: ${persistedVal || 'VAZIO'} | Rede: ${netInfo} | Erros: ${postErrors.join(' | ') || 'nenhum'}`
          );

          if (postErrors.length === 0 && persistedVal) {
            savedOk = true;
            break;
          }

          lastErrorMsg = postErrors.join(' | ') || 'Campo ficou vazio após recarregar a página.';
          if (idx < uniqueCandidates.length - 1) {
            console.warn(`⚠️ [CLOUDDY ${label}] Formato rejeitado (${lastErrorMsg}). Tentando próximo formato...`);
          }
        }

        // FALLBACK FINAL: Se o Clouddy recusou o link (ex: bloqueio de IP/validação), sobe o arquivo .m3u direto em #form_m3u
        if (!savedOk && m3uCheck?.ok && m3uCheck.buffer) {
          const fileInput = page.locator('#form_m3u, input[type="file"][name*="m3u" i], input[type="file"]').first();
          if (await fileInput.count().catch(() => 0)) {
            console.log(`📤 [CLOUDDY ${label} FALLBACK UPLOAD] Link recusado. Enviando arquivo playlist.m3u (${m3uCheck.size} bytes) em #form_m3u...`);
            await matchedUrl.loc.fill('').catch(() => {});
            await fileInput.setInputFiles({
              name: `playlist_${label.toLowerCase()}.m3u`,
              mimeType: 'audio/x-mpegurl',
              buffer: m3uCheck.buffer,
            });
            await page.waitForTimeout(800);
            await clickFormSubmitButton(
              page,
              [
                'form button[type="submit"]:not([name="locale"]):not(.dropdown-item)',
                'button[type="submit"].btn-success:not([name="locale"]):not(.dropdown-item)',
                'button.btn-success:not([name="locale"]):not(.dropdown-item)',
                'button:has-text("Salvar"):not(.dropdown-item)',
                'button:has-text("Save"):not(.dropdown-item)',
              ],
              `SALVAR ARQUIVO ${label}`
            );
            await Promise.race([
              page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null),
              page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => null),
              page.waitForTimeout(6000),
            ]);
            const uploadErrors = await page
              .evaluate(() =>
                Array.from(document.querySelectorAll('.alert-danger, .form-error-message, .invalid-feedback'))
                  .map((n) => String(n.innerText || n.textContent || '').replace(/\s+/g, ' ').trim())
                  .filter((t) => t && !/xtreamcodes/i.test(t))
              )
              .catch(() => []);
            console.log(`📤 [CLOUDDY ${label} UPLOAD RESULTADO] Erros: ${uploadErrors.join(' | ') || 'nenhum (ENVIADO COM SUCESSO)'}`);
            if (uploadErrors.length === 0) {
              savedOk = true;
            }
          }
        }

        if (!savedOk) {
          throw new Error(`Playlist ${label} não foi aceita pelo Clouddy (${lastErrorMsg}). Pré-teste M3U: HTTP ${m3uCheck?.status ?? '-'} / #EXTM3U=${m3uCheck?.isM3u ?? false}`);
        }
      } finally {
        page.off('response', onResponse);
      }
    }

    // 10. Insere nos dois caminhos exigidos: TV e VOD usando o formato nativo XtreamCodes do Clouddy
    await savePlaylistToPath('https://console.clouddy.online/user/tv-playlist/edit', tvListUrl, 'TV');
    await savePlaylistToPath('https://console.clouddy.online/user/vod-playlist/edit', vodListUrl, 'VOD');

    console.log(`✅ [CLOUDDY CONCLUÍDO] Conta criada, confirmada, login validado e listas injetadas em TV e VOD: ${clouddyEmail}`);
    return {
      ok: true,
      clouddyEmail,
      clouddyPassword,
    };
  } catch (err) {
    console.error('❌ [CLOUDDY AUTO] Erro:', err.message);
    return { ok: false, error: err.message };
  } finally {
    if (browser) await browser.close().catch(() => {});
    isClouddyBusy = false;
  }
}

module.exports = { addPlaylistToClouddy, registerIncomingClouddyEmail };
