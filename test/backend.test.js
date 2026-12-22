const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');
const Calc = require('../../frontend/public/calc');
const { createAccess } = require('../lib/access');
const sheets = require('../lib/spreadsheets');

const EMAIL = 'pessoa@claro.com.br';
function setup(users = [], requests = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'acesso-'));
  fs.writeFileSync(path.join(directory, 'access-control.json'), JSON.stringify({ users }));
  fs.writeFileSync(path.join(directory, 'access-requests.json'), JSON.stringify(requests));
  return { directory, access: createAccess({ github: { isConfigured: false }, directory, env: { SESSION_SECRET: 's' } }) };
}

test('senha antiga em texto vira hash e continua valendo', async () => {
  const { directory, access } = setup([{ name: 'P', email: EMAIL, password: 'segredo-1', authorized: true }]);
  await assert.rejects(access.login(EMAIL, 'errada'), /inválidos/);
  await assert.rejects(access.login(EMAIL, ''), /inválidos/);
  const session = await access.login(EMAIL.toUpperCase(), 'segredo-1');
  assert.equal((await access.readSession(session.token)).email, EMAIL);
  assert.equal(await access.readSession(`${session.token}x`), null);
  assert.ok(!fs.readFileSync(path.join(directory, 'access-control.json'), 'utf8').includes('segredo-1'));
  assert.ok(!JSON.stringify(session).includes('scrypt'));
});

test('solicitação recusada pode ser refeita e, aprovada, libera a entrada', async () => {
  const { access } = setup();
  const actor = { email: 'chefe@claro.com.br' };
  const request = () => access.requestAccess({ name: 'P', email: EMAIL, password: 'segredo-2' });
  const first = await request();
  await assert.rejects(request(), /pendente/);
  await access.resolveRequest(first.id, { approved: false, actor });
  const second = await request();
  assert.ok(!('passwordHash' in (await access.listPending())[0]));
  await access.resolveRequest(second.id, { approved: true, canApprove: false, actor });
  assert.equal((await access.login(EMAIL, 'segredo-2')).user.canApprove, false);
  assert.equal((await access.listPending()).length, 0);
});

test('número decimal da planilha não vira milhar', () => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([{ KM_FO_SOBREPOSTA: 1.234 }, { KM_FO_SOBREPOSTA: '2.014,59' }]), 'A');
  const rows = sheets.parseWorkbookRows(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }), 'a.xlsx');
  assert.equal(rows.reduce((sum, row) => sum + Calc.parseNumeric(row.KM_FO_SOBREPOSTA), 0), 1.234 + 2014.59);
  assert.equal(sheets.parseWorkbookRows(Buffer.from('CIDADE;KM\nSão Paulo;2.014,59\n'), 'a.csv')[0].KM, '2.014,59');
});

test('nome e escolha da planilha', () => {
  const now = new Date('2026-12-23T01:00:00Z');
  assert.equal(sheets.uploadPath('irArea', 'extracao.xlsx', {}, now), '20261222_IR_AREA.xlsx');
  assert.equal(sheets.uploadPath('irArea', '20261201_x.xls', {}, now), '20261201_IR_AREA.xls');
  assert.equal(sheets.pickLatest('irArea', ['20261201_IR_AREA.xlsx', '20261215_IR_AREA.xlsx', 'IR_AREA.xlsx']), '20261215_IR_AREA.xlsx');
  assert.equal(sheets.configuredPath('inventario', { GITHUB_PATH: 'IR_AREA.xlsx' }), '');
  assert.deepEqual(sheets.missingColumns('inventario', [{ 'QTD_POSTES (AU)': 1, KM_FO_SOBREPOSTA: 2 }]), []);
});

test('situação, cidade e colunas parecidas', () => {
  assert.equal(Calc.isCompleted('Concluído'), true);
  assert.equal(Calc.isCompleted('Não concluído'), false);
  const source = Calc.prepare([
    { Cidade: 'SAO PAULO', Status: 'Concluído', HP: 5, CAIXA_x0020_NAP_x0020_CTO_x0020_: 1, CAIXA_x0020_NAP_x0020_CTO_x0020_0: 10 },
    { Cidade: 'São Paulo', HP: 7 }, { HP_x0020_MDU: 100, Status: 'Concluído' }
  ]);
  assert.deepEqual(Calc.listPlaces([source]).cities, ['São Paulo']);
  assert.equal(Calc.filterSource(source, { city: 'São Paulo' }).rows.length, 2);
  assert.deepEqual(Calc.countNodes(source), { total: 3, done: 2 });
  const [hp, nap] = Calc.compare({ sharepoint: source }, [{ listType: 'field', listField: 'HP' }, { listType: 'sumNames', listNames: ['CAIXA_x0020_NAP_x0020_CTO_x0020_'] }]);
  assert.equal(hp.project, 12);
  assert.equal(nap.project, 1);
});
