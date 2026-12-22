require('dotenv').config({ path: require('path').join(__dirname, '.env') });

const path = require('path');
const compression = require('compression');
const express = require('express');
const multer = require('multer');
const { createAccess, AccessError, isClaroEmail } = require('./lib/access');
const { createGitHub, GitHubError } = require('./lib/github');
const { createSharePoint } = require('./lib/sharepoint');
const sheets = require('./lib/spreadsheets');

const DATA_TTL_MS = Math.max(30, Number(process.env.CACHE_TTL_SECONDS) || 300) * 1000;
const MAX_UPLOAD_MB = 40;

const github = createGitHub();
const sharepoint = createSharePoint();
const access = createAccess({ github, directory: path.join(__dirname, 'config') });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 } });

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

const allowedOrigins = new Set((process.env.ALLOWED_ORIGINS
  || 'https://dashboardinventariogpon.netlify.app,http://localhost:3000,http://localhost:5173,http://localhost:5500,http://localhost:8080,http://127.0.0.1:3000,http://127.0.0.1:5173,http://127.0.0.1:5500')
  .split(',').map((origin) => origin.trim().replace(/\/$/, '')).filter(Boolean));

app.use((req, res, next) => {
  const { origin } = req.headers;
  res.vary('Origin');
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer' });
  if (origin && allowedOrigins.has(origin)) {
    res.set({
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '600'
    });
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store');
  return next();
});

app.use(compression());
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, '..', 'frontend', 'public')));

const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const field = (req, name, max = 200) => (typeof req.body?.[name] === 'string' ? req.body[name].trim().slice(0, max) : '');

/* ---------- Acesso ---------- */

const attempts = new Map();
const ATTEMPT_WINDOW_MS = 15 * 60000;
setInterval(() => {
  for (const [key, entry] of attempts) if (Date.now() - entry.startedAt > ATTEMPT_WINDOW_MS) attempts.delete(key);
}, ATTEMPT_WINDOW_MS).unref();

// Freia tentativa e erro de senha sem bloquear a rede inteira da empresa, que sai pelo mesmo IP.
function limitAttempts(req, res, next) {
  const count = (key) => {
    let entry = attempts.get(key);
    if (!entry || Date.now() - entry.startedAt > ATTEMPT_WINDOW_MS) attempts.set(key, (entry = { startedAt: Date.now(), total: 0 }));
    entry.total += 1;
    return entry.total;
  };
  if (count(`${req.ip}|${field(req, 'email').toLowerCase()}`) > 10 || count(req.ip) > 200) {
    return res.status(429).json({ error: 'Muitas tentativas. Aguarde 15 minutos e tente de novo.' });
  }
  return next();
}

const requireUser = asyncRoute(async (req, res, next) => {
  req.user = await access.readSession(req.get('authorization')?.replace(/^Bearer\s+/i, ''));
  if (!req.user) return res.status(401).json({ error: 'Sua sessão terminou. Entre de novo.' });
  return next();
});

function requireApprover(req, res, next) {
  if (req.user.canApprove) return next();
  return res.status(403).json({ error: 'Seu usuário não tem permissão para fazer isso.' });
}

function validateCredentials(req, res, next) {
  if (!isClaroEmail(field(req, 'email'))) return res.status(400).json({ error: 'Use um e-mail @claro.com.br.' });
  if (!field(req, 'password')) return res.status(400).json({ error: 'Informe a senha.' });
  return next();
}

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.post('/api/access/login', limitAttempts, validateCredentials, asyncRoute(async (req, res) => {
  const session = await access.login(field(req, 'email'), field(req, 'password'), req.body.rememberMe === true);
  attempts.delete(`${req.ip}|${field(req, 'email').toLowerCase()}`);
  res.json(session);
}));

app.post('/api/access/request', limitAttempts, validateCredentials, asyncRoute(async (req, res) => {
  const name = field(req, 'name', 120);
  if (!name) return res.status(400).json({ error: 'Informe seu nome completo.' });
  if (field(req, 'password').length < 8) return res.status(400).json({ error: 'A senha precisa ter pelo menos 8 caracteres.' });
  await access.requestAccess({ name, email: field(req, 'email'), password: field(req, 'password') });
  return res.status(201).json({ ok: true });
}));

app.get('/api/access/me', requireUser, (req, res) => res.json({ user: access.publicUser(req.user) }));

app.get('/api/access/requests', requireUser, requireApprover, asyncRoute(async (req, res) => {
  res.json({ requests: await access.listPending() });
}));

app.post('/api/access/requests/:id', requireUser, requireApprover, asyncRoute(async (req, res) => {
  if (typeof req.body?.approved !== 'boolean') return res.status(400).json({ error: 'Informe se a solicitação foi aprovada ou recusada.' });
  const request = await access.resolveRequest(req.params.id, { approved: req.body.approved, canApprove: req.body.canApprove === true, actor: req.user });
  return res.json({ ok: true, request });
}));

/* ---------- Dados ---------- */

let dataCache = null;
let dataPromise = null;

async function readSpreadsheet(kind, rootFiles) {
  const filePath = sheets.configuredPath(kind) || sheets.pickLatest(kind, await rootFiles());
  if (!filePath) throw new GitHubError(`Nenhuma planilha ${sheets.KINDS[kind].label} foi encontrada no repositório.`, 404);
  const content = await github.readFile(filePath);
  if (!content) throw new GitHubError(`A planilha ${filePath} não foi encontrada no repositório.`, 404);
  const rows = sheets.parseWorkbookRows(content, filePath);
  if (!rows.length) throw new GitHubError(`A planilha ${filePath} está vazia.`, 422);
  // A data do nome do arquivo é a da extração; sem ela, vale o dia em que a planilha foi enviada.
  const changed = sheets.datePrefix(filePath) ? null : await github.lastChange(filePath).catch(() => null);
  return { path: filePath, rows, date: sheets.datePrefix(filePath) || (changed && sheets.brazilDay(changed)) };
}

async function loadData() {
  let files = null;
  const rootFiles = () => (files ||= github.listRootFiles());
  const warnings = [];
  const [primary, secondary, irArea, inventario] = await Promise.all([
    sharepoint.readList(sharepoint.primaryList),
    sharepoint.readList(sharepoint.secondaryList).catch((error) => {
      warnings.push(`A lista ${sharepoint.secondaryList} não carregou, então o indicador Node está zerado: ${error.message}`);
      return [];
    }),
    readSpreadsheet('irArea', rootFiles),
    readSpreadsheet('inventario', rootFiles)
  ]);
  return {
    loadedAt: Date.now(),
    payload: {
      rows: { sharepoint: primary, sharepointSecondary: secondary, irArea: irArea.rows, inventario: inventario.rows },
      files: { irArea: irArea.path, inventario: inventario.path },
      extractionDates: { irArea: irArea.date, inventario: inventario.date },
      updatedAt: new Date().toISOString(),
      warnings
    }
  };
}

async function getData(force) {
  if (!force && dataCache && Date.now() - dataCache.loadedAt < DATA_TTL_MS) return dataCache.payload;
  // Várias pessoas abrindo ao mesmo tempo compartilham a mesma leitura.
  if (!dataPromise) {
    dataPromise = loadData()
      .then((result) => (dataCache = result))
      .finally(() => { dataPromise = null; });
  }
  return (await dataPromise).payload;
}

app.get('/api/dashboard-data', requireUser, asyncRoute(async (req, res) => {
  res.json(await getData(req.query.refresh === '1'));
}));

app.post('/api/spreadsheets', requireUser, requireApprover, upload.single('file'), asyncRoute(async (req, res) => {
  const kind = req.body?.kind;
  if (!Object.hasOwn(sheets.KINDS, kind)) return res.status(400).json({ error: 'Tipo de planilha desconhecido.' });
  const { label } = sheets.KINDS[kind];
  if (!req.file || !/\.(xlsx|xls|csv)$/i.test(req.file.originalname)) {
    return res.status(400).json({ error: `Escolha um arquivo .xlsx, .xls ou .csv para ${label}.` });
  }

  let rows;
  try {
    rows = sheets.parseWorkbookRows(req.file.buffer, req.file.originalname);
  } catch {
    return res.status(400).json({ error: `Não foi possível abrir a planilha ${label}. Salve de novo pelo Excel e tente outra vez.` });
  }
  if (!rows.length) return res.status(400).json({ error: `A planilha ${label} não tem linhas de dados na primeira aba.` });
  const missing = sheets.missingColumns(kind, rows);
  if (missing.length) return res.status(400).json({ error: `O arquivo escolhido para ${label} não tem a coluna ${missing.join(' nem ')}. Confira se os arquivos não estão trocados.` });

  const target = sheets.uploadPath(kind, req.file.originalname);
  await github.writeFile(target, req.file.buffer, `Atualizar ${label}`);
  dataCache = null;
  console.log(JSON.stringify({ event: 'spreadsheet_updated', path: target, rows: rows.length, user: req.user.email }));
  return res.status(201).json({ ok: true, path: target, rows: rows.length });
}));

app.get('/api/test-github', requireUser, requireApprover, asyncRoute(async (req, res) => {
  const repository = await github.describe();
  res.json({ ok: true, owner: github.owner, repo: github.repo, private: Boolean(repository.private), defaultBranch: repository.default_branch });
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Endereço não encontrado.' }));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof AccessError) return res.status(error.status).json({ error: error.message });
  if (error instanceof multer.MulterError) {
    return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? `O arquivo passa de ${MAX_UPLOAD_MB} MB.` : 'O envio do arquivo falhou.' });
  }
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'O conteúdo enviado não é um JSON válido.' });
  console.error(JSON.stringify({ event: 'request_error', path: req.path, message: error.message }));
  return res.status(502).json({ error: error.message || 'O servidor não conseguiu concluir o pedido.' });
});

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(JSON.stringify({ event: 'server_started', port, github: github.isConfigured })));
}

module.exports = { app };
