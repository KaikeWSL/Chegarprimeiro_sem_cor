const API = 'https://api.github.com';

class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function createGitHub(env = process.env) {
  const { GITHUB_TOKEN: token, GITHUB_OWNER: owner, GITHUB_REPO: repo } = env;
  const isConfigured = Boolean(token && owner && repo);

  async function request(path, { accept = 'application/vnd.github+json', ...options } = {}) {
    if (!isConfigured) throw new GitHubError('Configure GITHUB_TOKEN, GITHUB_OWNER e GITHUB_REPO no servidor.', 500);
    const response = await fetch(`${API}/repos/${owner}/${repo}${path}`, {
      ...options,
      headers: { Accept: accept, Authorization: `Bearer ${token}`, 'User-Agent': 'claro-inventario', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(120000)
    });
    if (response.ok) return response;

    const { message = '' } = await response.json().catch(() => ({}));
    if (response.status === 404) throw new GitHubError(`Não encontrado no GitHub (${owner}/${repo}).`, 404);
    if ([401, 403].includes(response.status)) {
      throw new GitHubError(`O token do GitHub não tem permissão em ${owner}/${repo}. Confira se ele tem "Contents: Read and write" e se o SSO da organização está habilitado.`, response.status);
    }
    throw new GitHubError(message || `O GitHub respondeu com erro ${response.status}.`, response.status);
  }

  const contentPath = (path) => `/contents/${String(path).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')}`;
  const orNull = (error) => {
    if (error.status === 404) return null;
    throw error;
  };

  // O formato "raw" devolve o arquivo inteiro; o formato padrão vem vazio acima de 1 MB.
  async function readFile(path) {
    const response = await request(contentPath(path), { accept: 'application/vnd.github.raw+json' }).catch(orNull);
    return response && Buffer.from(await response.arrayBuffer());
  }

  async function writeFile(path, content, message) {
    for (let attempt = 0; ; attempt += 1) {
      const current = await request(contentPath(path)).then((response) => response.json()).catch(orNull);
      try {
        await request(contentPath(path), {
          method: 'PUT',
          body: JSON.stringify({ message, content: Buffer.from(content).toString('base64'), sha: current?.sha })
        });
        return;
      } catch (error) {
        if (error.status !== 409 || attempt > 1) throw error; // 409: alguém gravou no mesmo instante
      }
    }
  }

  async function listRootFiles() {
    const entries = await (await request('/contents/')).json();
    return entries.filter((entry) => entry.type === 'file').map((entry) => entry.name);
  }

  async function lastChange(path) {
    const commits = await (await request(`/commits?per_page=1&path=${encodeURIComponent(path)}`)).json();
    return commits[0]?.commit?.author?.date || null;
  }

  const describe = async () => (await request('')).json();

  return { isConfigured, owner, repo, readFile, writeFile, listRootFiles, lastChange, describe };
}

module.exports = { createGitHub, GitHubError };
