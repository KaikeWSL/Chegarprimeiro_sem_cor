const XLSX = require('xlsx');

const KINDS = {
  irArea: { label: 'IR_AREA', pattern: /IR_AREA/i, env: 'GITHUB_PATH_IR', columns: ['QTD_HPS_TOTAL', 'AREA_TECNICA'] },
  inventario: { label: 'INVENTARIO_IR', pattern: /INVENTARIO/i, env: 'GITHUB_PATH_INVENTARIO', columns: ['QTD_POSTES', 'KM_FO_SOBREPOSTA'] }
};

/*
 * Muitas extrações terminam em .xls ou .xlsx, mas por dentro são uma página HTML ou um texto separado por tabulação.
 * Reconhece pelo conteúdo, não pela extensão.
 */
function readAsText(buffer) {
  const isZip = buffer[0] === 0x50 && buffer[1] === 0x4b;
  const isOldExcel = buffer[0] === 0xd0 && buffer[1] === 0xcf;
  const isBiff = buffer[0] === 0x09 && buffer[1] <= 0x08;
  if (isZip || isOldExcel || isBiff) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.toString('utf16le').slice(1);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('windows-1252').decode(buffer);
  }
}

/*
 * raw: true mantém cada valor como está no arquivo. Sem isso, a biblioteca lê textos no padrão americano
 * e "2.458,68" vira 2,45868; e, nas células numéricas, 1,234 vira "1.234".
 */
function parseWorkbookRows(content) {
  if (!content?.length) return [];
  const buffer = Buffer.from(content);
  const text = readAsText(buffer);
  const workbook = text === null ? XLSX.read(buffer, { type: 'buffer', raw: true }) : XLSX.read(text, { type: 'string', raw: true });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  return sheet ? XLSX.utils.sheet_to_json(sheet, { defval: '', raw: true }) : [];
}

// "20261015_IR_AREA.xlsx" -> "2026-10-15"
function datePrefix(path) {
  const match = String(path || '').split('/').pop().match(/^(\d{4})(\d{2})(\d{2})/);
  if (!match) return null;
  const day = `${match[1]}-${match[2]}-${match[3]}`;
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day) ? day : null;
}

const brazilDay = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(date));

// GITHUB_PATH é aceito por compatibilidade, mas só para a planilha que o nome indica: nunca para as duas.
function configuredPath(kind, env = process.env) {
  const { env: name, pattern } = KINDS[kind];
  const generic = pattern.test(env.GITHUB_PATH || '') ? env.GITHUB_PATH : '';
  return String(env[name] || generic || '').trim().replace(/^\/+/, '');
}

function pickLatest(kind, files) {
  return files
    .filter((name) => /\.(xlsx|xls|csv)$/i.test(name) && KINDS[kind].pattern.test(name))
    .sort((a, b) => (datePrefix(b) || '').localeCompare(datePrefix(a) || '') || b.localeCompare(a))[0] || '';
}

// Onde gravar a planilha enviada. Sem data no nome, usa a de hoje, para que ela seja reconhecida como a mais nova.
function uploadPath(kind, originalName, env = process.env, now = new Date()) {
  const configured = configuredPath(kind, env);
  if (configured) return configured;
  const extension = (String(originalName).match(/\.(xlsx|xls|csv)$/i)?.[0] || '.xlsx').toLowerCase();
  const day = (datePrefix(originalName) || brazilDay(now)).replace(/-/g, '');
  return `${day}_${KINDS[kind].label}${extension}`;
}

function missingColumns(kind, rows) {
  const plain = (value) => String(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const headers = Object.keys(rows[0] || {}).map(plain);
  return KINDS[kind].columns.filter((column) => !headers.some((header) => header.includes(plain(column))));
}

module.exports = { KINDS, parseWorkbookRows, datePrefix, brazilDay, configuredPath, pickLatest, uploadPath, missingColumns };
