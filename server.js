require('dotenv').config();
const express = require('express');
const sql = require('mssql');
const fs = require('node:fs');
const path = require('node:path');

const app = express();
app.use(express.json({ limit: '32kb' }));
const clientDist = path.join(__dirname, 'dist');
app.use(express.static(clientDist));

const ollamaUrl = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
const model = process.env.OLLAMA_MODEL || 'llama3.2:1b';
const ollamaTimeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS || 180000);

function getDbConfig() {
  const envPath = path.join(__dirname, '.env');
  const fileEnv = fs.existsSync(envPath) ? require('dotenv').parse(fs.readFileSync(envPath)) : {};
  const setting = (key, fallback) => fileEnv[key] ?? process.env[key] ?? fallback;
  return {
    server: setting('DB_SERVER', 'NAPEANS'),
    database: setting('DB_NAME', 'universities'),
    user: setting('DB_USER', 'sa'),
    password: setting('DB_PASSWORD', ''),
    options: {
      encrypt: setting('DB_ENCRYPT', 'false') === 'true',
      trustServerCertificate: setting('DB_TRUST_CERT', 'true') !== 'false',
      enableArithAbort: true
    },
    connectionTimeout: 10000,
    requestTimeout: 20000,
    pool: { max: 5, min: 0, idleTimeoutMillis: 30000 }
  };
}

let poolState;
const pool = async () => {
  const config = getDbConfig();
  const key = JSON.stringify(config);
  if (poolState?.key === key) return poolState.promise;
  const previous = poolState?.promise;
  const promise = new sql.ConnectionPool(config).connect().catch(err => {
    if (poolState?.promise === promise) poolState = null;
    throw err;
  });
  poolState = { key, promise };
  if (previous) previous.then(oldPool => setTimeout(() => oldPool.close().catch(() => {}), 30000)).catch(() => {});
  return promise;
};
async function askOllama(prompt, format) {
  const response = await fetch(`${ollamaUrl}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, prompt, stream: false, ...(format ? { format } : {}) }),
    signal: AbortSignal.timeout(ollamaTimeoutMs)
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`Ollama returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  const data = await response.json();
  return data.response || '';
}

async function getSchema(db) {
  const result = await db.request().query(`
    SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE
    FROM INFORMATION_SCHEMA.COLUMNS
    ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION
  `);
  return result.recordset;
}

function quoteIdentifier(value) {
  return `[${String(value).replace(/]/g, ']]')}]`;
}

function makeDateCountQuery(question, schema) {
  if (!/\bcount\b/i.test(question) || !/\bdate[\s-]*wise\b/i.test(question)) return null;
  const tables = [...new Map(schema.map(c => [`${c.TABLE_SCHEMA}.${c.TABLE_NAME}`.toLowerCase(), { schema: c.TABLE_SCHEMA, table: c.TABLE_NAME }])).values()];
  const q = question.toLowerCase();
  const matches = tables.filter(t => q.includes(t.table.toLowerCase()));
  if (!matches.length) return null;
  const selected = matches.sort((a, b) => b.table.length - a.table.length)[0];
  const columns = schema.filter(c => c.TABLE_SCHEMA === selected.schema && c.TABLE_NAME === selected.table);
  const dateColumn = columns.find(c => c.COLUMN_NAME.toLowerCase() === 'logdate')
    || columns.find(c => /^(date|datetime|datetime2|smalldatetime)$/.test(c.DATA_TYPE.toLowerCase()));
  if (!dateColumn) return null;
  const table = `${quoteIdentifier(selected.schema)}.${quoteIdentifier(selected.table)}`;
  const date = quoteIdentifier(dateColumn.COLUMN_NAME);
  return `SELECT TOP (500) CONVERT(date, ${date}) AS [date], COUNT_BIG(*) AS [count]\nFROM ${table}\nGROUP BY CONVERT(date, ${date})\nORDER BY [date] DESC`;
}

function getTableCatalog(schema) {
  const grouped = new Map();
  for (const column of schema) {
    const key = `${column.TABLE_SCHEMA}.${column.TABLE_NAME}`.toLowerCase();
    if (!grouped.has(key)) grouped.set(key, { schema: column.TABLE_SCHEMA, table: column.TABLE_NAME, columns: [] });
    grouped.get(key).columns.push(column.COLUMN_NAME);
  }
  return [...grouped.values()].map(t => {
    const columns = t.columns.filter(name => {
      const zone = name.match(/^ZONE(\d+)_/i);
      return !zone || Number(zone[1]) <= 2;
    });
    return { ...t, catalog: `${t.schema}.${t.table}: ${columns.join(', ')}` };
  });
}

function rankTablesByWords(question, catalog) {
  const stop = new Set(['a','an','and','are','by','count','data','each','for','from','give','how','i','in','is','last','list','me','of','on','per','please','show','the','this','to','today','what','which','with']);
  const words = value => String(value).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1 && !stop.has(w));
  const questionWords = new Set(words(question));
  const scored = catalog.map(t => {
    const tableWords = new Set(words(`${t.table} ${t.columns.join(' ')}`));
    let score = [...questionWords].reduce((sum, word) => sum + (tableWords.has(word) ? (words(t.table).includes(word) ? 3 : 1) : 0), 0);
    if (/\b(average|mean)\b/i.test(question) && /_avg\b/i.test(t.table)) score += 3;
    if (/\b(raw|detail|individual)\b/i.test(question) && /_avg\b/i.test(t.table)) score -= 2;
    if (/^backup_/i.test(t.table) && catalog.some(other => other.table.toLowerCase() === t.table.replace(/^backup_/i, '').toLowerCase())) score -= 2;
    return { table: t, score };
  }).sort((a, b) => b.score - a.score);
  return scored.filter(x => x.score > 0).slice(0, 3).map(x => x.table);
}

async function getRelevantSchema(question, schema) {
  const catalog = getTableCatalog(schema);
  const loweredQuestion = question.toLowerCase();
  const named = catalog.filter(t => loweredQuestion.includes(t.table.toLowerCase()));
  if (named.length) return schema.filter(c => named.some(t => t.schema === c.TABLE_SCHEMA && t.table === c.TABLE_NAME));

  const tableList = catalog.map(t => t.catalog).join('\n');
  const prompt = `Choose up to 3 SQL Server tables that best contain the information requested. Return only JSON: {"tables":["schema.table"]}. Use exact names from the catalog. If unsure, choose the closest tables based on their columns.\nQUESTION: ${question}\nTABLES:\n${tableList}`;
  try {
    const raw = await askOllama(prompt, { type: 'object', properties: { tables: { type: 'array', items: { type: 'string' } } }, required: ['tables'] });
    const parsed = JSON.parse(raw);
    const selected = catalog.filter(t => Array.isArray(parsed.tables) && parsed.tables.some(name => String(name).toLowerCase() === `${t.schema}.${t.table}`.toLowerCase() || String(name).toLowerCase() === t.table.toLowerCase()));
    if (selected.length) return schema.filter(c => selected.some(t => t.schema === c.TABLE_SCHEMA && t.table === c.TABLE_NAME));
  } catch (err) {
    console.warn('Table selection fallback:', err.message);
  }
  const ranked = rankTablesByWords(question, catalog);
  if (ranked.length) return schema.filter(c => ranked.some(t => t.schema === c.TABLE_SCHEMA && t.table === c.TABLE_NAME));
  return schema;
}
function extractSql(responseText) {
  let text = String(responseText || '').trim();
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed.sql === 'string') text = parsed.sql.trim();
  } catch {}
  text = text.replace(/^```(?:sql)?\s*/i, '').replace(/\s*```$/, '').trim();
  const selectAt = text.search(/\bselect\b/i);
  if (selectAt > 0 && /^\s*(?:sql\s*:\s*)?$/i.test(text.slice(0, selectAt))) text = text.slice(selectAt).trim();
  return text;
}

function validateReadOnlyQuery(query) {
  const q = query.trim();
  if (!/^select\b/i.test(q)) throw new Error('The model did not return a usable SELECT query. Try including the exact table name and date column.');
  if (/[;]/.test(q) || /--|\/\*/.test(q)) throw new Error('The generated query contained disallowed SQL syntax. Please rephrase your question.');
  if (/\b(insert|update|delete|merge|drop|alter|create|truncate|exec(?:ute)?|grant|revoke|into|openrowset|opendatasource|xp_\w+)\b/i.test(q)) {
    throw new Error('The generated query included a blocked SQL operation. Please rephrase your question.');
  }
  return q;
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool();
    res.json({ ok: true, model, database: getDbConfig().database });
  } catch (err) {
    res.status(503).json({ ok: false, error: err.message, model, database: getDbConfig().database });
  }
});

app.post('/api/chat', async (req, res) => {
  const question = String(req.body?.message || '').trim();
  if (!question || question.length > 2000) return res.status(400).json({ error: 'Enter a question (up to 2,000 characters).' });
  try {
    const db = await pool();
    const schema = await getSchema(db);
    if (!schema.length) return res.status(400).json({ error: 'No tables were found in this database.' });

    let statement = makeDateCountQuery(question, schema);
    let result;
    if (statement) {
      statement = validateReadOnlyQuery(statement);
      result = await db.request().query(statement);
    } else {
      const relevantSchema = await getRelevantSchema(question, schema);
      const schemaText = relevantSchema.map(c => `[${c.TABLE_SCHEMA}].[${c.TABLE_NAME}].[${c.COLUMN_NAME}] (${c.DATA_TYPE})`).join('\n');
      let queryError = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        const sqlPrompt = `You answer the user's database question by writing exactly one SQL Server SELECT query. Return only JSON with a string property sql. The value must start with SELECT, with no Markdown or explanation. Use only these available columns. Use the user's meaning to select the right fields and filters; do not require the user to name tables. Never modify data. Use TOP (100), maximum 500 rows. Do not use comments or semicolons. For date-wise counts, group by CONVERT(date, the date/logdate column), return date and COUNT_BIG(*), ordered by date. If the schema cannot answer the request, return {"sql":""}.\nQUESTION: ${question}\nAVAILABLE SCHEMA:\n${schemaText}${queryError ? `\nPREVIOUS QUERY ERROR: ${queryError}\nRevise the query to fix this error.` : ''}`;
        const generated = await askOllama(sqlPrompt, { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] });
        statement = extractSql(generated);
        if (!statement) {
          queryError = 'No SQL SELECT query was returned.';
          continue;
        }
        try {
          statement = validateReadOnlyQuery(statement);
          result = await db.request().query(statement);
          break;
        } catch (err) {
          queryError = err.message;
          if (attempt === 1) throw err;
        }
      }
      if (!statement || !result) return res.json({ answer: 'I could not map that question to the available database tables and columns. Try describing the information, date range, or grouping you want.', rows: [], sql: null });
    }
    const rows = result.recordset;
    const summaryPrompt = `Explain these SQL results in concise, user-friendly language. Answer the user's question directly, mention when there are no matching rows, and do not invent facts.\nQUESTION: ${question}\nROWS (${rows.length} shown):\n${JSON.stringify(rows.slice(0, 100))}`;
    const answer = await askOllama(summaryPrompt);
    res.json({ answer: answer.trim() || `Found ${rows.length} matching rows.`, rows: rows.slice(0, 100), sql: statement });
  } catch (err) {
    console.error('Chat request failed:', err.message);
    const message = err.name === 'AbortError' || err.name === 'TimeoutError'
      ? 'Ollama took too long to respond. Check that it is running and try again.'
      : err.code === 'ECONNREFUSED' || err.code === 'ETIMEOUT'
        ? 'Could not connect to SQL Server. Check the server and database settings in .env.'
        : err.message || 'Request failed.';
    res.status(500).json({ error: message });
  }
});

const port = Number(process.env.PORT || 3000);
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(clientDist, 'index.html'), err => { if (err) next(); });
});
app.listen(port, () => console.log(`Ollama SQL Chat is running at http://localhost:${port}`));





