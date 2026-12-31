require('dotenv').config();
const express = require('express');
const sql = require('mssql');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ChromaClient, DefaultEmbeddingFunction } = require('chromadb');

const app = express();
app.use(express.json({ limit: '32kb' }));
const clientDist = path.join(__dirname, 'dist');
app.use(express.static(clientDist));

const chromaUrl = (process.env.CHROMA_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const chromaCollectionName = process.env.CHROMA_COLLECTION || 'uploaded_documents';
const chroma = new ChromaClient({ path: chromaUrl });
const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 10 }
});
const documentExtensions = new Set(['.pdf', '.docx', '.txt', '.md']);
const uploadJobs = new Map();
const chatJobs = new Map();

function splitIntoChunks(value, maxLength = 1200, overlap = 160) {
  const text = String(value).replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').trim();
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxLength, text.length);
    if (end < text.length) {
      const boundary = text.lastIndexOf(' ', end);
      if (boundary > start + Math.floor(maxLength / 2)) end = boundary;
    }
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= text.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}

async function extractDocumentText(file) {
  const extension = path.extname(file.originalname).toLowerCase();
  if (!documentExtensions.has(extension)) throw new Error(`${file.originalname}: use PDF, DOCX, TXT, or MD files.`);
  if (extension === '.pdf') return (await pdfParse(file.buffer)).text;
  if (extension === '.docx') return (await mammoth.extractRawText({ buffer: file.buffer })).value;
  return file.buffer.toString('utf8');
}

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

async function translateQuestionToEnglish(question, language) {
  const raw = await askOllama(
    `Translate this ${language} search question into concise English. Preserve names, dates, identifiers, and the user's intent. Do not answer it. Return JSON only: {"english":"..."}.\nQUESTION: ${question}`,
    { type: 'object', properties: { english: { type: 'string' } }, required: ['english'] }
  );
  try {
    const translated = JSON.parse(raw).english;
    return typeof translated === 'string' && translated.trim() ? translated.trim() : question;
  } catch {
    return question;
  }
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

function makeDateCountQuery(searchQuestion, schema) {
  if (!/\bcount\b/i.test(searchQuestion) || !/\bdate[\s-]*wise\b/i.test(searchQuestion)) return null;
  const tables = [...new Map(schema.map(c => [`${c.TABLE_SCHEMA}.${c.TABLE_NAME}`.toLowerCase(), { schema: c.TABLE_SCHEMA, table: c.TABLE_NAME }])).values()];
  const q = searchQuestion.toLowerCase();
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

async function getRelevantSchema(searchQuestion, schema) {
  const catalog = getTableCatalog(schema);
  const loweredQuestion = searchQuestion.toLowerCase();
  const named = catalog.filter(t => loweredQuestion.includes(t.table.toLowerCase()));
  if (named.length) return schema.filter(c => named.some(t => t.schema === c.TABLE_SCHEMA && t.table === c.TABLE_NAME));

  const tableList = catalog.map(t => t.catalog).join('\n');
  const prompt = `Choose up to 3 SQL Server tables that best contain the information requested. Return only JSON: {"tables":["schema.table"]}. Use exact names from the catalog. If unsure, choose the closest tables based on their columns.\nQUESTION: ${searchQuestion}\nTABLES:\n${tableList}`;
  try {
    const raw = await askOllama(prompt, { type: 'object', properties: { tables: { type: 'array', items: { type: 'string' } } }, required: ['tables'] });
    const parsed = JSON.parse(raw);
    const selected = catalog.filter(t => Array.isArray(parsed.tables) && parsed.tables.some(name => String(name).toLowerCase() === `${t.schema}.${t.table}`.toLowerCase() || String(name).toLowerCase() === t.table.toLowerCase()));
    if (selected.length) return schema.filter(c => selected.some(t => t.schema === c.TABLE_SCHEMA && t.table === c.TABLE_NAME));
  } catch (err) {
    console.warn('Table selection fallback:', err.message);
  }
  const ranked = rankTablesByWords(searchQuestion, catalog);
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

app.get('/api/vectors/health', async (_req, res) => {
  try {
    await chroma.heartbeat();
    res.json({ ok: true, collection: chromaCollectionName });
  } catch (err) {
    res.status(503).json({ ok: false, error: `Could not connect to Chroma at ${chromaUrl}: ${err.message}` });
  }
});

app.get('/api/documents/upload-progress/:id', (req, res) => {
  const job = uploadJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Upload progress not found.' });
  res.json({ phase: job.phase, completed: job.completed, total: job.total });
});
app.post('/api/documents/upload', (req, res, next) => {
  documentUpload.array('files', 10)(req, res, err => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'Each document must be 10 MB or smaller.'
      : err.code === 'LIMIT_FILE_COUNT'
        ? 'Upload up to 10 documents at a time.'
        : err.message || 'Could not read the uploaded documents.';
    res.status(400).json({ error: message });
  });
}, async (req, res) => {
  const jobId = String(req.get('x-upload-id') || '');
  const job = { phase: 'extracting', completed: 0, total: 0, cancelled: false };
  if (jobId) uploadJobs.set(jobId, job);
  res.on('close', () => { if (!res.writableEnded) job.cancelled = true; });

  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'Choose at least one document to upload.' });
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,61}[a-zA-Z0-9]$/.test(chromaCollectionName)) {
    return res.status(500).json({ error: 'CHROMA_COLLECTION must be 3–63 letters, numbers, underscores, or hyphens.' });
  }

  try {
    const prepared = [];
    for (const file of files) {
      const text = await extractDocumentText(file);
      const chunks = splitIntoChunks(text);
      if (!chunks.length) throw new Error(`${file.originalname}: no readable text was found. Scanned PDFs need OCR before upload.`);
      prepared.push({
        name: path.basename(file.originalname.replace(/\\/g, '/')),
        id: randomUUID(),
        chunks
      });
    }

    const totalChunks = prepared.reduce((total, file) => total + file.chunks.length, 0);
    job.phase = 'indexing';
    job.total = totalChunks;


    const ids = [];
    const documents = [];
    const metadatas = [];
    const uploadedAt = new Date().toISOString();
    for (const file of prepared) {
      file.chunks.forEach((chunk, index) => {
        ids.push(`${file.id}-${index}`);
        documents.push(chunk);
        metadatas.push({ filename: file.name, fileId: file.id, chunkIndex: index, uploadedAt });
      });
    }

    const collection = await chroma.getOrCreateCollection({
      name: chromaCollectionName,
      embeddingFunction: new DefaultEmbeddingFunction()
    });
    const batchSize = 100;
    for (let start = 0; start < totalChunks; start += batchSize) {
      if (job.cancelled) {
        await collection.delete({ ids });
        job.phase = 'cancelled';
        setTimeout(() => uploadJobs.delete(jobId), 60000).unref();
        return;
      }
      const end = Math.min(start + batchSize, totalChunks);
      await collection.add({
        ids: ids.slice(start, end),
        documents: documents.slice(start, end),
        metadatas: metadatas.slice(start, end)
      });
      job.completed = end;
    }
    if (job.cancelled) {
      await collection.delete({ ids });
      job.phase = 'cancelled';
      setTimeout(() => uploadJobs.delete(jobId), 60000).unref();
      return;
    }
    job.phase = 'complete';
    setTimeout(() => uploadJobs.delete(jobId), 60000).unref();
    res.json({
      ok: true,
      collection: chromaCollectionName,
      files: prepared.map(file => ({ name: file.name, chunks: file.chunks.length })),
      chunksAdded: totalChunks
    });
  } catch (err) {
    job.phase = 'failed';
    setTimeout(() => uploadJobs.delete(jobId), 60000).unref();
    console.error('Document upload failed:', err.message);
    res.status(500).json({ error: err.message || 'Could not save documents to Chroma.' });
  }
});

app.get('/api/chat/progress/:id', (req, res) => {
  const job = chatJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Chat progress not found.' });
  res.json({ phase: job.phase });
});
app.post('/api/chat', async (req, res) => {
  const question = String(req.body?.message || '').trim();
  const responseLanguage = ({ 'en-IN': 'English', 'hi-IN': 'Hindi', 'ta-IN': 'Tamil' })[req.body?.responseLanguage] || 'English';
  if (!question || question.length > 2000) return res.status(400).json({ error: 'Enter a question (up to 2,000 characters).' });
  const jobId = String(req.body?.jobId || '');
  const chatJob = { phase: 'documents' };
  if (jobId) chatJobs.set(jobId, chatJob);

  let documentSources = [];
  let sqlStatement = null;
  let rows = [];
  let sqlError = '';
  let searchQuestion = question;
  if (responseLanguage !== 'English') {
    chatJob.phase = 'translating';
    try { searchQuestion = await translateQuestionToEnglish(question, responseLanguage); }
    catch (err) { console.warn('Question translation unavailable:', err.message); }
  }

  try {
    const collection = await chroma.getCollection({ name: chromaCollectionName, embeddingFunction: new DefaultEmbeddingFunction() });
    const queryTexts = [...new Set([searchQuestion, question])];
    const matches = await collection.query({ queryTexts, nResults: 8 });
    const docs = (matches.documents || []).flat();
    const metadatas = (matches.metadatas || []).flat();
    const uniqueSources = new Map();
    docs.forEach((text, index) => {
      const content = String(text || '').trim();
      if (content && !uniqueSources.has(content)) uniqueSources.set(content, { filename: metadatas[index]?.filename || 'uploaded document', text: content });
    });
    documentSources = [...uniqueSources.values()];
  } catch (err) {
    if (!/not found|does not exist|404/i.test(err.message || '')) console.warn('Document search unavailable:', err.message);
  }

  chatJob.phase = 'database';
  const wantsDatabase = /(database|sql|table|records?|rows?|MES|HMI|count|latest results)/i.test(question + ' ' + searchQuestion);
  if (!documentSources.length || wantsDatabase) {
  try {
    const db = await pool();
    const schema = await getSchema(db);
    if (schema.length) {
      sqlStatement = makeDateCountQuery(searchQuestion, schema);
      if (sqlStatement) {
        sqlStatement = validateReadOnlyQuery(sqlStatement);
        const result = await db.request().query(sqlStatement);
        rows = result.recordset;
      } else {
        const relevantSchema = await getRelevantSchema(searchQuestion, schema);
        const schemaText = relevantSchema.map(c => `[${c.TABLE_SCHEMA}].[${c.TABLE_NAME}].[${c.COLUMN_NAME}] (${c.DATA_TYPE})`).join('\n');
        let queryError = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          const sqlPrompt = `You answer the user's database question by writing exactly one SQL Server SELECT query. Return only JSON with a string property sql. The value must start with SELECT, with no Markdown or explanation. Use only these available columns. Use the user's meaning to select the right fields and filters; do not require the user to name tables. Never modify data. Use TOP (100), maximum 500 rows. Do not use comments or semicolons. For date-wise counts, group by CONVERT(date, the date/logdate column), return date and COUNT_BIG(*), ordered by date. If the schema cannot answer the request, return {"sql":""}.\nQUESTION: ${searchQuestion}\nAVAILABLE SCHEMA:\n${schemaText}${queryError ? `\nPREVIOUS QUERY ERROR: ${queryError}\nRevise the query to fix this error.` : ''}`;
          const generated = await askOllama(sqlPrompt, { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] });
          const candidate = extractSql(generated);
          if (!candidate) break;
          try {
            sqlStatement = validateReadOnlyQuery(candidate);
            const result = await db.request().query(sqlStatement);
            rows = result.recordset;
            break;
          } catch (err) {
            queryError = err.message;
            sqlStatement = null;
            if (attempt === 1) throw err;
          }
        }
      }
    } else sqlError = 'No tables were found in the database.';
  } catch (err) {
    sqlError = err.name === 'AbortError' || err.name === 'TimeoutError' ? 'Ollama took too long to respond.' : err.code === 'ECONNREFUSED' || err.code === 'ETIMEOUT' ? 'Could not connect to SQL Server.' : err.message || 'Database lookup failed.';
    console.warn('SQL lookup unavailable:', sqlError);
  }
  }

  chatJob.phase = 'generating';
  if (!documentSources.length && !sqlStatement) {
    chatJob.phase = 'complete';
    setTimeout(() => chatJobs.delete(jobId), 60000).unref();
    return res.status(sqlError ? 500 : 200).json({ answer: sqlError ? `${sqlError} No matching uploaded document content was found either.` : 'I could not find relevant information in the uploaded documents or database.', rows: [], sql: null });
  }

  try {
    const documentText = documentSources.map((source, index) => `[Document ${index + 1}: ${source.filename}]\n${source.text}`).join('\n\n');
    const summaryPrompt = `Answer the user in ${responseLanguage}, even if the question or source material uses another language. Use the uploaded document excerpts as the primary source. Use database rows only when the question explicitly asks for database, SQL, table, or record information. Treat the provided sources as the only factual sources; do not invent details. If the excerpts do not contain the answer, say so clearly. Cite the source filename when using document information.\nQUESTION: ${question}\nUPLOADED DOCUMENT EXCERPTS:\n${documentText || '(No relevant excerpts found.)'}\nDATABASE ROWS (${rows.length}):\n${JSON.stringify(rows.slice(0, 100))}`;
    const answer = await askOllama(summaryPrompt);
    chatJob.phase = 'complete';
    setTimeout(() => chatJobs.delete(jobId), 60000).unref();
    res.json({ answer: answer.trim() || 'I could not form an answer from the available sources.', rows: rows.slice(0, 100), sql: sqlStatement });
  } catch (err) {
    chatJob.phase = 'failed';
    setTimeout(() => chatJobs.delete(jobId), 60000).unref();
    console.error('Chat response failed:', err.message);
    res.status(500).json({ error: err.message || 'Could not generate an answer.' });
  }
});

const port = Number(process.env.PORT || 3000);
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(clientDist, 'index.html'), err => { if (err) next(); });
});
app.listen(port, () => console.log(`Ollama SQL Chat is running at http://localhost:${port}`));





