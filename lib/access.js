const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const CACHE_MS = 60000;
const USERS_FILE = 'access-control.json';
const REQUESTS_FILE = 'access-requests.json';

const emailKey = (value) => String(value || '').trim().toLowerCase();
const isClaroEmail = (value) => /^[^\s@]+@claro\.com\.br$/.test(emailKey(value));
const publicUser = ({ name, email, canApprove }) => ({ name, email, canApprove: Boolean(canApprove) });
const publicRequest = ({ id, name, email, requestedAt, status }) => ({ id, name, email, requestedAt, status });

class AccessError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('base64url')}$${(await scrypt(String(password), salt, 32)).toString('base64url')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const actual = await scrypt(String(password), Buffer.from(salt, 'base64url'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// Troca senhas gravadas em texto (formato antigo) por hash. Devolve true se algo mudou.
async function protectPasswords(entries) {
  let changed = false;
  for (const entry of entries) {
    if (entry.password === undefined) continue;
    if (entry.password && !entry.passwordHash) entry.passwordHash = await hashPassword(String(entry.password).trim());
    delete entry.password;
    changed = true;
  }
  return changed;
}

/*
 * Usuários e solicitações de acesso. Com o GitHub configurado, os arquivos ficam em config/ no repositório,
 * porque o disco do Render é apagado a cada publicação. Sem GitHub, ficam na pasta config/ local.
 */
function createAccess({ github, directory, env = process.env }) {
  const cache = new Map();
  let queue = Promise.resolve();

  const localPath = (file) => path.join(directory, file);
  const readLocal = (file) => {
    try {
      return JSON.parse(fs.readFileSync(localPath(file), 'utf8').replace(/^\ufeff/, ''));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error(`O arquivo config/${file} está inválido: ${error.message}`);
    }
  };

  async function save(file, value, message) {
    const content = `${JSON.stringify(value, null, 2)}\n`;
    if (github.isConfigured) {
      await github.writeFile(`config/${file}`, content, message);
    } else {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(localPath(file), content);
    }
    cache.set(file, { value, loadedAt: Date.now() });
  }

  async function read(file, fallback, { fresh = false } = {}) {
    const cached = cache.get(file);
    if (!fresh && cached && Date.now() - cached.loadedAt < CACHE_MS) return cached.value;

    let value = null;
    if (github.isConfigured) {
      const content = await github.readFile(`config/${file}`);
      value = content?.length ? JSON.parse(content.toString('utf8').replace(/^\ufeff/, '')) : null;
    }
    value = value || readLocal(file) || fallback;
    const entries = Array.isArray(value) ? value : (value.users ||= []);
    if (await protectPasswords(entries)) {
      await save(file, value, 'Proteger senhas de acesso').catch((error) => console.error('[acesso] senhas antigas não foram regravadas:', error.message));
    }
    cache.set(file, { value, loadedAt: Date.now() });
    return value;
  }

  // Uma gravação por vez, para duas aprovações simultâneas não se sobrescreverem.
  function exclusive(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  let environmentUsers = null;
  async function getEnvironmentUsers() {
    if (environmentUsers) return environmentUsers;
    let list = [];
    try {
      list = JSON.parse(env.UPDATE_ACCESS_USERS || env.ACCESS_CONTROL_USERS || '[]');
    } catch {
      console.error('[acesso] UPDATE_ACCESS_USERS contém um JSON inválido e foi ignorado.');
    }
    if (!Array.isArray(list)) list = [];
    if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
      list = [{ name: env.ADMIN_NAME || 'Administrador', email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD, authorized: true, canApprove: true }, ...list];
    }
    // O hash destas senhas muda a cada início do servidor, então a sessão é amarrada à senha original.
    for (const user of list) user.stampSource = String(user.password || user.passwordHash || '');
    await protectPasswords(list);
    environmentUsers = list;
    return list;
  }

  async function findUser(email) {
    const key = emailKey(email);
    if (!key) return null;
    const match = (user) => emailKey(user.email) === key;
    return (await getEnvironmentUsers()).find(match) || (await read(USERS_FILE, { users: [] })).users.find(match) || null;
  }

  /* ---------- Sessão ---------- */

  const secret = crypto.createHash('sha256')
    .update(`sessao:${env.SESSION_SECRET || env.GITHUB_TOKEN || env.CLIENT_SECRET || crypto.randomBytes(32).toString('hex')}`)
    .digest();
  const sign = (body) => crypto.createHmac('sha256', secret).update(body).digest('base64url');
  // Muda junto com a senha: trocar a senha encerra as sessões abertas.
  const stamp = (user) => sign(`senha:${user.stampSource || user.passwordHash}`).slice(0, 16);

  function createSession(user, remember) {
    const expiresAt = Date.now() + (remember ? 30 * 24 : 12) * 3600000;
    const body = Buffer.from(JSON.stringify({ email: emailKey(user.email), exp: expiresAt, stamp: stamp(user) })).toString('base64url');
    return { token: `${body}.${sign(body)}`, expiresAt };
  }

  async function readSession(token) {
    const [body, signature] = String(token || '').split('.');
    if (!body || !signature) return null;
    const expected = Buffer.from(sign(body));
    const received = Buffer.from(signature);
    if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) return null;
    const { email, exp, stamp: sessionStamp } = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (exp < Date.now()) return null;
    const user = await findUser(email);
    return user?.authorized && stamp(user) === sessionStamp ? user : null;
  }

  async function login(email, password, remember) {
    const user = await findUser(email);
    // Confere uma senha mesmo sem usuário, para o tempo de resposta não revelar quais e-mails existem.
    const valid = await verifyPassword(String(password).trim(), user?.passwordHash || 'scrypt$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    if (!user || !valid) throw new AccessError('E-mail ou senha inválidos.', 401);
    if (!user.authorized) throw new AccessError('Seu acesso está suspenso. Fale com um administrador.', 403);
    return { ...createSession(user, remember), user: publicUser(user) };
  }

  /* ---------- Solicitações ---------- */

  const isPending = (request) => (request.status || 'pending') === 'pending';
  const listPending = async () => (await read(REQUESTS_FILE, [])).filter(isPending).map(publicRequest);

  const requestAccess = ({ name, email, password }) => exclusive(async () => {
    if (await findUser(email)) throw new AccessError('Este e-mail já tem acesso. Entre com a sua senha.', 409);
    const requests = await read(REQUESTS_FILE, [], { fresh: true });
    if (requests.some((request) => isPending(request) && emailKey(request.email) === emailKey(email))) {
      throw new AccessError('Já existe uma solicitação pendente para este e-mail.', 409);
    }
    const request = {
      id: `req-${crypto.randomUUID()}`,
      name,
      email: emailKey(email),
      passwordHash: await hashPassword(password),
      requestedAt: new Date().toISOString(),
      status: 'pending'
    };
    await save(REQUESTS_FILE, [...requests, request], 'Registrar solicitação de acesso');
    return publicRequest(request);
  });

  const resolveRequest = (id, { approved, canApprove, actor }) => exclusive(async () => {
    const requests = structuredClone(await read(REQUESTS_FILE, [], { fresh: true }));
    const request = requests.find((item) => item.id === id && isPending(item));
    if (!request) throw new AccessError('Esta solicitação já foi respondida ou não existe mais.', 404);

    if (approved) {
      const control = structuredClone(await read(USERS_FILE, { users: [] }, { fresh: true }));
      control.users = control.users.filter((user) => emailKey(user.email) !== emailKey(request.email));
      control.users.push({
        name: request.name,
        email: request.email,
        passwordHash: request.passwordHash,
        authorized: true,
        canApprove: Boolean(canApprove),
        notes: `Acesso liberado por ${actor.email}.`
      });
      await save(USERS_FILE, control, 'Liberar acesso de usuário');
    }
    // A senha protegida só precisa existir enquanto a solicitação está pendente.
    delete request.passwordHash;
    Object.assign(request, { status: approved ? 'approved' : 'rejected', updatedAt: new Date().toISOString(), resolvedBy: actor.email });
    await save(REQUESTS_FILE, requests, 'Responder solicitação de acesso');
    return publicRequest(request);
  });

  return { login, readSession, listPending, requestAccess, resolveRequest, publicUser };
}

module.exports = { createAccess, AccessError, isClaroEmail, hashPassword, verifyPassword };
