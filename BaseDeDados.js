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

async function readSimpleSheet(spreadsheetId, requestedName, accessToken) {
  const titles = await getSheetTitles(spreadsheetId, accessToken);
  const sheetName = titles.includes(requestedName) ? requestedName : titles[0];
  if (!sheetName) {
    throw new Error(`Nenhuma aba foi encontrada na planilha ${spreadsheetId}.`);
  }
  return parseSimpleSheet(await getSheetValues(spreadsheetId, sheetName, accessToken));
}

async function readStudents(accessToken) {
  const months = [
    'JANEIRO', 'FEVEREIRO', 'MARÇO', 'ABRIL', 'MAIO', 'JUNHO',
    'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'
  ];
  const titles = await getSheetTitles(SPREADSHEET_IDS.ALUNOS, accessToken);
  const availableMonths = months.filter(month => titles.includes(month));
  const monthData = await Promise.all(availableMonths.map(async mes => ({
    mes,
    data: await getSheetValues(SPREADSHEET_IDS.ALUNOS, mes, accessToken, 'UNFORMATTED_VALUE')
  })));
  const result = [];

  monthData.forEach(({ mes, data }) => {
    if (!data.length) return;
    for (let rowIndex = 2; rowIndex < data.length; rowIndex++) {
      const unidade = String(data[rowIndex][0] || '').trim();
      if (!unidade || isStudentSummaryRow(unidade)) continue;

      for (let column = 1; column < data[0].length - 3; column += 2) {
        const titulo = String(data[0][column] || data[0][column - 1] || '')
          .replace(/\s+/g, ' ')
          .trim();
        const turmas = Number(data[rowIndex][column]) || 0;
        const alunos = Number(data[rowIndex][column + 1]) || 0;
        if (alunos <= 0 && turmas <= 0) continue;

        let turno = 'Integral/Outros';
        let serie = titulo;
        if (titulo.includes('Matutino')) {
          turno = 'Matutino';
          serie = titulo.replace('Matutino', '').trim();
        } else if (titulo.includes('Vespertino')) {
          turno = 'Vespertino';
          serie = titulo.replace('Vespertino', '').trim();
        } else if (titulo.includes('Integral')) {
          turno = 'Integral';
          serie = titulo.replace('Integral', '').trim();
        } else if (titulo.includes('EJA')) {
          turno = 'Noturno';
          serie = 'EJA';
        }
        result.push({ mes, unidade, serie, turno, turmas, alunos });
      }
    }
  });
  return result;
}

async function loadDashboardData(tab, accessToken) {
  switch (tab) {
    case 'alunos':
      return { alunos: await readStudents(accessToken) };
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

export { isEmailAuthorized, loadDashboardData };
