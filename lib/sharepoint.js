const TIMEOUT_MS = 60000;
const MAX_PAGES = 200;

function createSharePoint(env = process.env) {
  const primaryList = String(env.SHAREPOINT_LIST_NAME || '').trim() || 'ResumoDashInventario';
  const secondaryList = String(env.SHAREPOINT_SECONDARY_LIST_NAME || env.SHAREPOINT_FALLBACK_LIST_NAME || env.SHAREPOINT_LIST_NAME_2 || '').trim() || 'Inventario_Gpon';
  let token = null;

  async function getToken() {
    if (token && token.expiresAt > Date.now()) return token.value;
    const { TENANT_ID, CLIENT_ID, CLIENT_SECRET } = env;
    if (!TENANT_ID || !CLIENT_ID || !CLIENT_SECRET) throw new Error('Configure TENANT_ID, CLIENT_ID e CLIENT_SECRET no servidor.');
    const response = await fetch(`https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Falha ao autenticar no Microsoft Entra ID: ${String(data.error_description || response.status).split(/\r?\n/)[0]}`);
    token = { value: data.access_token, expiresAt: Date.now() + Math.max(60, Number(data.expires_in || 3600) - 120) * 1000 };
    return token.value;
  }

  async function get(url) {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${await getToken()}`, Accept: 'application/json;odata.metadata=none' },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok) return data;
      if ((response.status !== 429 && response.status < 500) || attempt >= 3) {
        throw new Error(data?.error?.message || `O SharePoint respondeu com erro ${response.status}.`);
      }
      const wait = Number(response.headers.get('retry-after')) * 1000 || 500 * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 20000)));
    }
  }

  async function readList(listName) {
    if (!env.SHAREPOINT_SITE_URL) throw new Error('Configure SHAREPOINT_SITE_URL no servidor.');
    const site = new URL(env.SHAREPOINT_SITE_URL);
    let url = `https://graph.microsoft.com/v1.0/sites/${site.hostname}:${site.pathname.replace(/\/+$/, '')}:/lists/${encodeURIComponent(listName)}/items?$expand=fields&$top=1000`;
    const rows = [];
    for (let page = 1; url; page += 1) {
      if (page > MAX_PAGES) throw new Error(`A lista ${listName} é maior do que o limite de leitura.`);
      const data = await get(url);
      for (const { fields = {} } of data.value || []) {
        rows.push(Object.fromEntries(Object.entries(fields).filter(([key, value]) => !key.startsWith('@') && value !== null)));
      }
      url = data['@odata.nextLink'] || null;
    }
    return rows;
  }

  return { primaryList, secondaryList, readList };
}

module.exports = { createSharePoint };
