const SPREADSHEET_IDS = {
  AUTORIZADOS: '19lwjLPzwzWwGbrlMUtu0-QqNUYp47ns_QBZg1wryZKQ',
  ALUNOS: '1TVkq7hn1BN1Es66Ztt3OyxQUriA3JunwxNflg-_j8xY',
  SERVIDORES: '1T8MKUlJMe4nLKL8KuzHGZk0kgfHBEu9nrS7Cfa7zmYA',
  ESTAGIARIOS: '1iplln-veJP83ucyXXPkZD8JrVFqGxuXPoJBL2BPHN78',
  EDITAIS: '1iRQpn5JMK4FF8Ic-EegMdUmKxQPGdoDsmeXYDJ50P6M',
  UNIDADES: '1TVkq7hn1BN1Es66Ztt3OyxQUriA3JunwxNflg-_j8xY',
  CONTATOS_SEDUC: '1SHcEeXU7JE3C89aaa_IXw7gnr5TESvRBwXNVEx6M6oY'
};

const GOOGLE_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const STUDENT_MONTHS = [
  'JANEIRO', 'FEVEREIRO', 'MARÇO', 'ABRIL', 'MAIO', 'JUNHO',
  'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'
];
const STUDENT_TOTAL_SHEET = 'TOTAL E GRÁFICOS';
const MAX_CONCURRENT_REQUESTS = 3;
const requestQueue = [];
const sheetTitlesCache = new Map();
let activeRequests = 0;

function drainRequestQueue() {
  while (activeRequests < MAX_CONCURRENT_REQUESTS && requestQueue.length) {
    const request = requestQueue.shift();
    activeRequests++;
    request().finally(() => {
      activeRequests--;
      drainRequestQueue();
    });
  }
}

function queuedFetch(url, accessToken) {
  return new Promise((resolve, reject) => {
    requestQueue.push(async () => {
      try {
        resolve(await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` }
        }));
      } catch (error) {
        reject(error);
      }
    });
    drainRequestQueue();
  });
}

async function readApiResponse(response) {
  const body = await response.text();
  let payload = {};
  if (body) {
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error('A API do Google retornou uma resposta inválida.');
    }
  }
  if (!response.ok) {
    throw new Error(payload.error?.message || `Falha na API do Google (HTTP ${response.status}).`);
  }
  return payload;
}

async function getSheetTitles(spreadsheetId, accessToken) {
  if (!sheetTitlesCache.has(spreadsheetId)) {
    const url = `${GOOGLE_API_BASE}/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties.title`;
    const promise = queuedFetch(url, accessToken)
      .then(readApiResponse)
      .then(data => (data.sheets || []).map(sheet => sheet.properties.title))
      .catch(error => {
        sheetTitlesCache.delete(spreadsheetId);
        throw error;
      });
    sheetTitlesCache.set(spreadsheetId, promise);
  }
  return sheetTitlesCache.get(spreadsheetId);
}

async function getValuesInRange(spreadsheetId, range, accessToken, valueRenderOption = 'FORMATTED_VALUE') {
  const params = new URLSearchParams({
    valueRenderOption,
    majorDimension: 'ROWS'
  });
  const url = `${GOOGLE_API_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?${params}`;
  const data = await readApiResponse(await queuedFetch(url, accessToken));
  return data.values || [];
}

async function getSheetValues(spreadsheetId, sheetName, accessToken, valueRenderOption = 'FORMATTED_VALUE') {
  const range = `'${sheetName.replace(/'/g, "''")}'!A:ZZ`;
  return getValuesInRange(spreadsheetId, range, accessToken, valueRenderOption);
}

function columnName(index) {
  let number = index + 1;
  let name = '';
  while (number > 0) {
    const remainder = (number - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    number = Math.floor((number - 1) / 26);
  }
  return name;
}

function isEmailHeader(header) {
  const normalized = String(header ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return normalized === 'email' || normalized === 'emailinstitucional';
}

async function isEmailAuthorized(email, accessToken) {
  const spreadsheetId = SPREADSHEET_IDS.AUTORIZADOS;
  const sheetTitles = await getSheetTitles(spreadsheetId, accessToken);
  if (!sheetTitles.length) {
    throw new Error('A planilha de autorização não contém abas.');
  }

  const emailColumnsBySheet = await Promise.all(sheetTitles.map(async sheetName => {
    const escapedName = `'${sheetName.replace(/'/g, "''")}'`;
    const headerRows = await getValuesInRange(spreadsheetId, `${escapedName}!A1:ZZ1`, accessToken);
    return (headerRows[0] || [])
      .map((header, index) => isEmailHeader(header) ? index : -1)
      .filter(index => index >= 0)
      .map(index => ({ sheetName: escapedName, column: columnName(index) }));
  }));
  const emailColumns = emailColumnsBySheet.flat();
  if (!emailColumns.length) {
    throw new Error('Não foi encontrada uma coluna "E-mail" ou "E-mail institucional" na primeira linha da planilha de autorização.');
  }

  const allowedEmails = await Promise.all(emailColumns.map(async ({ sheetName, column }) => {
    const values = await getValuesInRange(
      spreadsheetId,
      `${sheetName}!${column}2:${column}`,
      accessToken
    );
    return values.flat().map(value => String(value ?? '').trim().toLowerCase());
  }));
  const normalizedEmail = String(email ?? '').trim().toLowerCase();
  return allowedEmails.flat().includes(normalizedEmail);
}

function parseSimpleSheet(values) {
  if (values.length < 2) return [];
  const headers = values[0].map(header => String(header ?? '').trim());
  return values.slice(1)
    .filter(row => row.join('').trim() !== '')
    .map(row => {
      const record = {};
      headers.forEach((header, index) => {
        if (header) {
          const value = String(row[index] ?? '').trim();
          record[header] = isPersonalDocumentHeader(header) ? maskPersonalDocument(value) : value;
        }
      });
      return record;
    });
}

function isPersonalDocumentHeader(header) {
  const normalized = header.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return /(^|[^a-z0-9])(cpf|cnpj|rg|cnh|pis|pasep|nis|nit|niss|ctps|rne|crnm|cns|crm|oab|coren|crea|crp|cro|crf|passaporte|titulo de eleitor|titulo eleitoral|identidade|registro geral|carteira de identidade|carteira de trabalho|carteira profissional|cartao sus|cartao nacional de saude|certidao|reservista|documentos?)(?=$|[^a-z0-9])/.test(normalized);
}

function maskPersonalDocument(value) {
  const characters = [...value];
  const identifierPositions = [];
  characters.forEach((character, index) => {
    if (/[\p{L}\p{N}]/u.test(character)) identifierPositions.push(index);
  });

  const hasDigits = /\d/.test(value);
  if (identifierPositions.length < 5 || (!hasDigits && /\s/.test(value))) return value;

  const visibleFrom = identifierPositions.length - 2;
  const visiblePositions = new Set(identifierPositions.slice(visibleFrom));
  return characters
    .map((character, index) => identifierPositions.includes(index) && !visiblePositions.has(index) ? '*' : character)
    .join('');
}

function isStudentSummaryRow(unit) {
  const normalized = String(unit)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  return /^(total|subtotal|geral|soma|somatorio)(?:\b|$)/.test(normalized);
}

function normalizeStudentHeader(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function classifyStudentStage(title) {
  const normalized = normalizeStudentHeader(title);
  const earlyChildhood = new Set([
    'bercariointegral',
    'preescolaimatutino',
    'preescolaivespertino',
    'preescolaiimatutino',
    'preescolaiivespertino'
  ]);
  if (earlyChildhood.has(normalized) || /^maternali{2,4}ntegral$/.test(normalized) ||
      normalized === 'educacaoinfantil') {
    return 'Educação Infantil';
  }

  const elementarySchool = new Set([
    '1anomatutino',
    '1anovespertino',
    '2anomatutino',
    '2anovespertino',
    '3anomatutino',
    '3anovespertino',
    '4anomatutino',
    '4anovespertino',
    '5anomatutino',
    '5anovespertino',
    '6ano',
    '7ano',
    '8ano',
    '9ano',
    'eja',
    'eja1ao4periodo',
    'ensinofundamental'
  ]);
  return elementarySchool.has(normalized) ? 'Ensino Fundamental' : '';
}

function parseStudentCount(value) {
  const count = Number(value);
  return Number.isFinite(count) ? count : 0;
}

function parseFlatStudentSheet(data, sheetName) {
  if (data.length < 2) return null;
  const headers = data[0].map(normalizeStudentHeader);
  const findColumn = (...patterns) => headers.findIndex(header =>
    patterns.some(pattern => pattern.test(header))
  );
  const columns = {
    unidade: findColumn(/(unidade|escola|cemei|nomedaunidade)/),
    etapa: findColumn(/^(etapa|segmento|nivel|etapadeensino)$/),
    serie: findColumn(/(serie|ano)/),
    turno: findColumn(/turno/),
    turmas: findColumn(/(turmas|quantidadeturmas|qtdturmas|numerodeturmas)/),
    alunos: findColumn(/(alunos|quantidadedealunos|qtdalunos|numerodealunos|alunosmatriculados)/)
  };
  if (columns.unidade < 0 || columns.turmas < 0 || columns.alunos < 0) return null;

  const rows = data.slice(1).flatMap(row => {
    const unidade = String(row[columns.unidade] ?? '').trim();
    if (!unidade) return [];
    const etapaValue = columns.etapa >= 0 ? String(row[columns.etapa] ?? '').trim() : '';
    const serie = columns.serie >= 0
      ? String(row[columns.serie] ?? '').trim()
      : etapaValue || 'Total';
    const turno = columns.turno >= 0 ? String(row[columns.turno] ?? '').trim() : '';
    const etapa = classifyStudentStage(etapaValue) || classifyStudentStage(`${serie} ${turno}`);
    if (!etapa) return [];
    const alunos = parseStudentCount(row[columns.alunos]);
    const turmas = parseStudentCount(row[columns.turmas]);
    if (alunos <= 0 && turmas <= 0) return [];
    return [{
      mes: sheetName,
      unidade,
      etapa,
      serie,
      turno: turno || 'Integral/Outros',
      turmas,
      alunos
    }];
  });
  const detailRows = rows.filter(row => !isStudentSummaryRow(row.unidade));
  return detailRows.length ? detailRows : rows;
}

function parseStudentMatrix(data, sheetName) {
  let groups = [];
  let headerRowIndex = -1;
  for (let rowIndex = 0; rowIndex < Math.min(3, data.length); rowIndex++) {
    const rowGroups = [];
    data[rowIndex].forEach((value, column) => {
      const title = String(value ?? '').replace(/\s+/g, ' ').trim();
      const etapa = classifyStudentStage(title);
      if (etapa) rowGroups.push({ title, etapa, column });
    });
    if (rowGroups.length > groups.length) {
      groups = rowGroups;
      headerRowIndex = rowIndex;
    }
  }
  if (!groups.length) return null;

  let unidadeColumn = 0;
  for (let rowIndex = 0; rowIndex <= headerRowIndex; rowIndex++) {
    const column = data[rowIndex].findIndex(value =>
      /(unidade|escola|cemei)/.test(normalizeStudentHeader(value))
    );
    if (column >= 0) {
      unidadeColumn = column;
      break;
    }
  }

  const details = [];
  const summaries = [];
  for (let rowIndex = headerRowIndex + 2; rowIndex < data.length; rowIndex++) {
    const unidade = String(data[rowIndex][unidadeColumn] ?? '').trim();
    if (!unidade) continue;

    for (const { title, etapa, column } of groups) {
      const turmas = parseStudentCount(data[rowIndex][column]);
      const alunos = parseStudentCount(data[rowIndex][column + 1]);
      if (alunos <= 0 && turmas <= 0) continue;

      let turno = 'Integral/Outros';
      let serie = title;
      if (/matutino/i.test(title)) {
        turno = 'Matutino';
        serie = title.replace(/matutino/i, '').trim();
      } else if (/vespertino/i.test(title)) {
        turno = 'Vespertino';
        serie = title.replace(/vespertino/i, '').trim();
      } else if (/integral/i.test(title)) {
        turno = 'Integral';
        serie = title.replace(/integral/i, '').trim();
      } else if (/eja/i.test(title)) {
        turno = 'Noturno';
        serie = 'EJA';
      }
      const record = { mes: sheetName, unidade, etapa, serie, turno, turmas, alunos };
      if (isStudentSummaryRow(unidade)) summaries.push(record);
      else details.push(record);
    }
  }
  return details.length ? details : summaries;
}

async function readSimpleSheet(spreadsheetId, requestedName, accessToken) {
  const titles = await getSheetTitles(spreadsheetId, accessToken);
  const sheetName = titles.includes(requestedName) ? requestedName : titles[0];
  if (!sheetName) {
    throw new Error(`Nenhuma aba foi encontrada na planilha ${spreadsheetId}.`);
  }
  return parseSimpleSheet(await getSheetValues(spreadsheetId, sheetName, accessToken));
}

async function getStudentSheetOptions(accessToken) {
  const titles = await getSheetTitles(SPREADSHEET_IDS.ALUNOS, accessToken);
  const monthSheets = STUDENT_MONTHS.filter(month => titles.includes(month));
  if (titles.includes(STUDENT_TOTAL_SHEET)) {
    monthSheets.push(STUDENT_TOTAL_SHEET);
  }
  if (!monthSheets.length) {
    throw new Error('Não foram encontradas abas mensais nem a aba "TOTAL E GRÁFICOS" na planilha de alunos.');
  }
  return monthSheets;
}

async function readStudents(accessToken, sheetName) {
  const availableSheets = await getStudentSheetOptions(accessToken);
  if (!availableSheets.includes(sheetName)) {
    throw new Error(`A aba "${sheetName}" não está disponível na planilha de alunos.`);
  }
  const data = await getSheetValues(
    SPREADSHEET_IDS.ALUNOS,
    sheetName,
    accessToken,
    'UNFORMATTED_VALUE'
  );
  if (!data.length) return [];
  const flatRows = parseFlatStudentSheet(data, sheetName);
  if (flatRows) return flatRows;
  const matrixRows = parseStudentMatrix(data, sheetName);
  if (matrixRows) return matrixRows;
  if (data.length > 1 && data.slice(1).some(row => row.some(value => String(value ?? '').trim()))) {
    throw new Error(`A aba "${sheetName}" contém dados, mas o formato de alunos não foi reconhecido.`);
  }
  return [];
}

async function loadDashboardData(tab, accessToken, studentSheet) {
  switch (tab) {
    case 'alunos':
      if (!studentSheet) {
        throw new Error('Selecione uma aba mensal ou "TOTAL E GRÁFICOS" para carregar os alunos.');
      }
      return { alunos: await readStudents(accessToken, studentSheet) };
    case 'servidores': {
      const [ativos, desligados] = await Promise.all([
        readSimpleSheet(SPREADSHEET_IDS.SERVIDORES, 'ATIVOS', accessToken),
        readSimpleSheet(SPREADSHEET_IDS.SERVIDORES, 'DESLIGADOS', accessToken)
      ]);
      return {
        servidores: [
          ...ativos.map(record => ({ ...record, GRUPO: 'Ativos' })),
          ...desligados.map(record => ({ ...record, GRUPO: 'Desligados' }))
        ]
      };
    }
    case 'estagiarios':
      return {
        estagiarios: await readSimpleSheet(SPREADSHEET_IDS.ESTAGIARIOS, '2026', accessToken)
      };
    case 'editais':
      return {
        editais: await readSimpleSheet(SPREADSHEET_IDS.EDITAIS, 'Página1', accessToken)
      };
    case 'unidades':
      return {
        unidades: await readSimpleSheet(
          SPREADSHEET_IDS.UNIDADES,
          'Cemeis e Escolas - 2026',
          accessToken
        )
      };
    case 'contatos': {
      const [predio, uteis] = await Promise.all([
        readSimpleSheet(SPREADSHEET_IDS.CONTATOS_SEDUC, 'PRÉDIO SEDUC', accessToken),
        readSimpleSheet(SPREADSHEET_IDS.CONTATOS_SEDUC, 'CONTATOS ÚTEIS', accessToken)
      ]);
      return {
        contatos: [
          ...predio.map(record => ({ ...record, ORIGEM: 'Prédio SEDUC' })),
          ...uteis.map(record => ({ ...record, ORIGEM: 'Contatos Úteis' }))
        ]
      };
    }
    default:
      throw new Error(`Aba desconhecida: ${tab}`);
  }
}

export { getStudentSheetOptions, isEmailAuthorized, loadDashboardData };
