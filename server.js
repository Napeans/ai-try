require('dotenv').config();
const express = require('express');
const sql = require('mssql');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const app = express();
app.use(express.json({ limit: '32kb' }));
const clientDist = path.join(__dirname, 'dist');
app.use(express.static(clientDist));

const pineconeApiKey = process.env.PINECONE_API_KEY || '';
const pineconeIndexName = process.env.PINECONE_INDEX || 'uploaded-documents';
const pineconeNamespace = process.env.PINECONE_NAMESPACE || '__default__';
const pineconeApiVersion = '2026-10';
let pineconeHostPromise;
const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 10 }
});
const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const documentExtensions = new Set(['.pdf', '.docx', '.txt', '.md']);
const uploadJobs = new Map();
const chatJobs = new Map();

async function pineconeControl(pathname) {
  if (!pineconeApiKey) throw new Error('Set PINECONE_API_KEY in .env to use Pinecone.');
  const response = await fetch(`https://api.pinecone.io${pathname}`, {
    headers: { 'Api-Key': pineconeApiKey, 'X-Pinecone-Api-Version': pineconeApiVersion },
    signal: AbortSignal.timeout(aiTimeoutMs)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Pinecone returned HTTP ${response.status}: ${data.message || data.error || 'Index lookup failed.'}`);
  return data;
}

async function getPineconeIndexHost() {
  if (!pineconeHostPromise) {
    pineconeHostPromise = pineconeControl(`/indexes/${encodeURIComponent(pineconeIndexName)}`).then(index => {
      if (!index.status?.ready) throw new Error(`Pinecone index "${pineconeIndexName}" is not ready.`);
      if (!index.host) throw new Error(`Pinecone did not return a host for index "${pineconeIndexName}".`);
      return index.host;
    }).catch(err => {
      pineconeHostPromise = null;
      throw err;
    });
  }
  return pineconeHostPromise;
}

async function pineconeData(pathname, body) {
  const host = await getPineconeIndexHost();
  const response = await fetch(`https://${host}${pathname}`, {
    method: 'POST',
    headers: { 'Api-Key': pineconeApiKey, 'X-Pinecone-Api-Version': pineconeApiVersion, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(aiTimeoutMs)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Pinecone returned HTTP ${response.status}: ${data.message || data.error || 'Index request failed.'}`);
  return data;
}

async function deletePineconeDocuments(ids) {
  const namespacePath = `/namespaces/${encodeURIComponent(pineconeNamespace)}/documents/delete`;
  for (let start = 0; start < ids.length; start += 1000) {
    await pineconeData(namespacePath, { ids: ids.slice(start, start + 1000) });
  }
}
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

const groqApiKey = process.env.GROQ_API_KEY || '';
const groqModel = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const aiTimeoutMs = Number(process.env.AI_TIMEOUT_MS || 120000);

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
      encrypt: setting('DB_ENCRYPT', 'true') === 'true',
      trustServerCertificate: setting('DB_TRUST_CERT', 'false') !== 'false',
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
async function askModel(prompt, format, maxCompletionTokens = 800) {
  if (!groqApiKey) throw new Error('Set GROQ_API_KEY in .env to use Groq.');
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${groqApiKey}` },
    body: JSON.stringify({
      model: groqModel,
      messages: [{ role: 'user', content: prompt }],
      max_completion_tokens: maxCompletionTokens,
      ...(format ? { response_format: { type: 'json_object' } } : {})
    }),
    signal: AbortSignal.timeout(aiTimeoutMs)
  });
  if (!response.ok) {
    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      const error = new Error(`Groq rate limit reached. Please wait ${retryAfter ? `${retryAfter} seconds` : 'a few seconds'} and retry.`);
      error.status = 429;
      throw error;
    }
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`Groq returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  const data = await response.json();
  return data.choices?.[0]?.message?.content || '';
}
let francDetectorPromise;
async function detectWithFranc(text) {
  const input = String(text || '').trim();
  if (input.length < 10) return 'und';
  try {
    if (!francDetectorPromise) francDetectorPromise = import('franc').then(module => module.franc);
    const franc = await francDetectorPromise;
    return franc(input, { minLength: 10 });
  } catch (err) {
    francDetectorPromise = null;
    console.warn('Statistical language detection unavailable:', err.message);
    return 'und';
  }
}
function languageFromFranc(code) {
  return ({ tam: 'Tamil', eng: 'English', hin: 'Hindi' })[code] || '';
}
function normalizeAnswer(value) {
  return String(value || '')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/\\([*_`{}\[\]()#+.!|>~-])/g, '$1')
    .replace(/\\\s*\r?\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
async function translateQuestionToEnglish(question, language) {
  const raw = await askModel(
    `Translate this ${language} search question into concise English. Preserve names, dates, identifiers, and the user's intent. Do not answer it. Return JSON only: {"english":"..."}.\nQUESTION: ${question}`,
    { type: 'object', properties: { english: { type: 'string' } }, required: ['english'] },
    200
  );
  try {
    const translated = JSON.parse(raw).english;
    return typeof translated === 'string' && translated.trim() ? translated.trim() : question;
  } catch {
    return question;
  }
}
async function convertTamilTranscriptToScript(transcript) {
  const raw = await askModel(
    `Convert this Tamil speech-recognition transcript into Tamil script. It may be written with Latin letters or contain badly recognized Tamil spellings. Correct only clear Tamil speech-recognition errors; preserve the speaker's meaning, names, numbers, and any English words. Do not translate it into English and do not answer it. Return JSON only: {"tamil":"..."}.\nTRANSCRIPT: ${transcript}`,
    { type: 'object', properties: { tamil: { type: 'string' } }, required: ['tamil'] },
    200
  );
  const converted = JSON.parse(raw).tamil;
  if (typeof converted !== 'string' || !converted.trim() || !/[\u0B80-\u0BFF]/u.test(converted)) {
    throw new Error('Tamil transcript conversion did not return Tamil script.');
  }
  return converted.trim();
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

  const ranked = rankTablesByWords(searchQuestion, catalog);
  if (ranked.length) return schema.filter(c => ranked.some(t => t.schema === c.TABLE_SCHEMA && t.table === c.TABLE_NAME));

  const tableList = catalog.map(t => `${t.schema}.${t.table}: ${t.columns.slice(0, 12).join(', ')}`).join('\n').slice(0, 10000);
  const prompt = `Choose up to 3 SQL Server tables that best contain the information requested. Return only JSON: {"tables":["schema.table"]}. Use exact names from the catalog. If unsure, choose the closest tables based on their columns.\nQUESTION: ${searchQuestion}\nTABLES:\n${tableList}`;
  try {
    const raw = await askModel(prompt, { type: 'object', properties: { tables: { type: 'array', items: { type: 'string' } } }, required: ['tables'] }, 200);
    const parsed = JSON.parse(raw);
    const selected = catalog.filter(t => Array.isArray(parsed.tables) && parsed.tables.some(name => String(name).toLowerCase() === `${t.schema}.${t.table}`.toLowerCase() || String(name).toLowerCase() === t.table.toLowerCase()));
    if (selected.length) return schema.filter(c => selected.some(t => t.schema === c.TABLE_SCHEMA && t.table === c.TABLE_NAME));
  } catch (err) {
    if (err.status === 429) throw err;
    console.warn('Table selection fallback:', err.message);
  }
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
    res.json({ ok: true, model: groqModel, database: getDbConfig().database });
  } catch (err) {
    res.status(503).json({ ok: false, error: err.message, model: groqModel, database: getDbConfig().database });
  }
});

app.post('/api/audio/transcribe', (req, res, next) => {
  audioUpload.single('audio')(req, res, err => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'Voice recordings must be 25 MB or smaller.' : err.message || 'Could not read the voice recording.';
    res.status(400).json({ error: message });
  });
}, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Record a question first.' });
  if (!groqApiKey) return res.status(503).json({ error: 'Set GROQ_API_KEY in .env to use voice search.' });
  try {
    const form = new FormData();
    form.append('file', new Blob([req.file.buffer], { type: req.file.mimetype || 'audio/webm' }), req.file.originalname || 'voice.webm');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'verbose_json');
    form.append('prompt', 'The speaker is speaking either Tamil or English. Identify the language actually spoken. For Tamil speech, transcribe the Tamil words in Tamil script and do not translate them into English. A phrase like "Nirovandudthin kadan, yawalavu" is Tamil; render it as "நிறுவனத்தின் கடன் எவ்வளவு?". Keep English words in English when the speaker code-switches.');
    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { authorization: `Bearer ${groqApiKey}` },
      body: form,
      signal: AbortSignal.timeout(aiTimeoutMs)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Groq transcription returned HTTP ${response.status}: ${data.error?.message || data.message || 'Transcription failed.'}`);
    let transcript = String(data.text || '').trim();
    // Do not trust Whisper's language label on short or noisy clips. Voice input
    // supports Tamil and English, so classify only those two languages.
    const responseLanguage = await detectVoiceLanguage(transcript, data.language);

    // Whisper sometimes recognizes Tamil words but writes them in Latin letters.
    // Re-run those clips with Tamil selected so the transcript and downstream search
    // use Tamil text consistently.
    const transcriptionLanguage = responseLanguage === 'Tamil' ? 'ta' : '';
    const hasNativeScript = responseLanguage === 'Tamil'
      ? /[\u0B80-\u0BFF]/u.test(transcript)
      : true;
    if (transcriptionLanguage && !hasNativeScript) {
      try {
        const retryForm = new FormData();
        retryForm.append('file', new Blob([req.file.buffer], { type: req.file.mimetype || 'audio/webm' }), req.file.originalname || 'voice.webm');
        retryForm.append('model', 'whisper-large-v3-turbo');
        retryForm.append('response_format', 'verbose_json');
        retryForm.append('language', transcriptionLanguage);
        retryForm.append('prompt', 'Transcribe the Tamil speech in Tamil script. For example, "Nirovandudthin kadan, yawalavu" means "நிறுவனத்தின் கடன் எவ்வளவு?". Keep English words in English when the speaker code-switches.');
        const retryResponse = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: { authorization: `Bearer ${groqApiKey}` },
          body: retryForm,
          signal: AbortSignal.timeout(aiTimeoutMs)
        });
        const retryData = await retryResponse.json().catch(() => ({}));
        if (retryResponse.ok && String(retryData.text || '').trim()) {
          transcript = String(retryData.text).trim();
        } else if (!retryResponse.ok) {
          console.warn('Native-script transcription retry failed:', retryData.error?.message || retryResponse.status);
        }
      } catch (retryError) {
        console.warn('Native-script transcription retry failed:', retryError.message);
      }
    }
    if (responseLanguage === 'Tamil' && !/[\u0B80-\u0BFF]/u.test(transcript)) {
      try {
        transcript = await convertTamilTranscriptToScript(transcript);
      } catch (conversionError) {
        console.warn('Tamil transcript conversion unavailable:', conversionError.message);
      }
    }
    res.json({ text: transcript, language: responseLanguage === 'Tamil' ? 'tamil' : 'english' });
  } catch (err) {
    console.error('Voice transcription failed:', err.message);
    res.status(500).json({ error: err.message || 'Could not transcribe the recording.' });
  }
});
app.get('/api/vectors/health', async (_req, res) => {
  try {
    await getPineconeIndexHost();
    res.json({ ok: true, collection: pineconeIndexName });
  } catch (err) {
    res.status(503).json({ ok: false, error: `Could not connect to Pinecone index "${pineconeIndexName}": ${err.message}` });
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

  const expiresOn = String(req.body?.expiresOn || '').trim();
  let expiresAt = null;
  if (expiresOn) {
    const parsedExpiration = new Date(`${expiresOn}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresOn) || Number.isNaN(parsedExpiration.getTime()) || parsedExpiration.toISOString().slice(0, 10) !== expiresOn) {
      return res.status(400).json({ error: 'Choose a valid expiration date.' });
    }
    expiresAt = new Date(`${expiresOn}T23:59:59.999Z`).toISOString();
  }

  try {
    const prepared = [];
    for (const file of files) {
      const text = await extractDocumentText(file);
      const chunks = splitIntoChunks(text);
      if (!chunks.length) throw new Error(`${file.originalname}: no readable text was found. Scanned PDFs need OCR before upload.`);
      prepared.push({ name: path.basename(file.originalname.replace(/\\/g, '/')), id: randomUUID(), chunks });
    }

    const totalChunks = prepared.reduce((total, file) => total + file.chunks.length, 0);
    job.phase = 'indexing';
    job.total = totalChunks;

    const uploadedAt = new Date().toISOString();
    const documents = [];
    for (const file of prepared) {
      file.chunks.forEach((chunk, index) => documents.push({
        _id: `${file.id}-${index}`,
        chunk_text: chunk,
        filename: file.name,
        fileId: file.id,
        chunkIndex: index,
        uploadedAt,
        approved: false,
        accessRole: req.body?.accessRole === 'management' ? 'management' : 'all',
        ...(expiresAt ? { expiresAt } : {})
      }));
    }

    const namespacePath = `/namespaces/${encodeURIComponent(pineconeNamespace)}/documents/upsert`;
    const batchSize = 96;
    for (let start = 0; start < totalChunks; start += batchSize) {
      if (job.cancelled) {
        await deletePineconeDocuments(documents.map(document => document._id));
        job.phase = 'cancelled';
        setTimeout(() => uploadJobs.delete(jobId), 60000).unref();
        return;
      }
      const end = Math.min(start + batchSize, totalChunks);
      await pineconeData(namespacePath, { documents: documents.slice(start, end) });
      job.completed = end;
    }
    if (job.cancelled) {
      await deletePineconeDocuments(documents.map(document => document._id));
      job.phase = 'cancelled';
      setTimeout(() => uploadJobs.delete(jobId), 60000).unref();
      return;
    }
    job.phase = 'complete';
    setTimeout(() => uploadJobs.delete(jobId), 60000).unref();
    res.json({
      ok: true,
      collection: pineconeIndexName,
      files: prepared.map(file => ({ id: file.id, name: file.name, chunks: file.chunks.length })),
      uploadedAt,
      expiresAt,
      chunksAdded: totalChunks
    });
  } catch (err) {
    job.phase = 'failed';
    setTimeout(() => uploadJobs.delete(jobId), 60000).unref();
    console.error('Document upload failed:', err.message);
    res.status(500).json({ error: err.message || 'Could not save documents to Pinecone.' });
  }
});
app.get('/api/documents', async (_req, res) => {
  try {
    const namespacePath = `/namespaces/${encodeURIComponent(pineconeNamespace)}/documents/fetch`;
    const chunks = [];
    let paginationToken;
    do {
      const page = await pineconeData(namespacePath, {
        filter: { fileId: { $exists: true } },
        include_fields: ['fileId', 'filename', 'chunkIndex', 'uploadedAt', 'expiresAt', 'approved', 'accessRole'],
        limit: 1000,
        ...(paginationToken ? { pagination_token: paginationToken } : {})
      });
      chunks.push(...Object.values(page.documents || {}));
      paginationToken = page.pagination?.next;
    } while (paginationToken);

    const byFile = new Map();
    for (const chunk of chunks) {
      if (!chunk.fileId) continue;
      const file = byFile.get(chunk.fileId) || {
        fileId: chunk.fileId,
        name: chunk.filename || 'Uploaded document',
        chunks: 0,
        uploadedAt: chunk.uploadedAt || null,
        expiresAt: chunk.expiresAt || null,
        accessRole: chunk.accessRole === 'management' ? 'management' : 'all',
        approved: chunk.approved === true
      };
      file.chunks += 1;
      if (chunk.uploadedAt && (!file.uploadedAt || chunk.uploadedAt < file.uploadedAt)) file.uploadedAt = chunk.uploadedAt;
      if (chunk.expiresAt) file.expiresAt = chunk.expiresAt;
      if (chunk.accessRole === 'management') file.accessRole = 'management';
      if (chunk.approved !== true) file.approved = false;
      byFile.set(chunk.fileId, file);
    }
    res.json({ documents: [...byFile.values()].sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || ''))) });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Could not load uploaded documents from Pinecone.' });
  }
});

app.patch('/api/documents/:fileId/approval', async (req, res) => {
  if (req.get('x-user-role') !== 'admin') return res.status(403).json({ error: 'Only an admin can approve documents.' });
  const fileId = String(req.params.fileId || '');
  if (!/^[0-9a-f-]{36}$/i.test(fileId)) return res.status(400).json({ error: 'Invalid document ID.' });
  if (typeof req.body?.approved !== 'boolean') return res.status(400).json({ error: 'Choose an approval status.' });
  try {
    const namespacePath = `/namespaces/${encodeURIComponent(pineconeNamespace)}/documents/fetch`;
    const page = await pineconeData(namespacePath, {
      filter: { fileId: { $eq: fileId } },
      include_fields: ['fileId'],
      limit: 10000
    });
    const ids = Object.keys(page.documents || {});
    if (!ids.length) return res.status(404).json({ error: 'Document not found.' });
    const updatePath = `/namespaces/${encodeURIComponent(pineconeNamespace)}/documents/update`;
    for (let start = 0; start < ids.length; start += 1000) {
      await pineconeData(updatePath, { documents: ids.slice(start, start + 1000).map(_id => ({ _id, approved: req.body.approved })) });
    }
    res.json({ ok: true, approved: req.body.approved });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Could not update document approval.' });
  }
});

app.delete('/api/documents/:fileId', async (req, res) => {
  const fileId = String(req.params.fileId || '');
  if (!/^[0-9a-f-]{36}$/i.test(fileId)) return res.status(400).json({ error: 'Invalid document ID.' });
  try {
    const namespacePath = `/namespaces/${encodeURIComponent(pineconeNamespace)}/documents/delete`;
    const result = await pineconeData(namespacePath, { filter: { fileId: { $eq: fileId } } });
    res.json({ ok: true, deleted: result.matched_records || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Could not delete the document from Pinecone.' });
  }
});
app.get('/api/chat/progress/:id', (req, res) => {
  const job = chatJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Chat progress not found.' });
  res.json({ phase: job.phase });
});
async function detectVoiceLanguage(transcript, transcriptionLanguageHint = '') {
  if (/[\u0B80-\u0BFF]/u.test(transcript)) return 'Tamil';
  const normalized = transcript.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const tamilHints = [
    /\benak(?:ku|ka)\b/i,
    /\b(?:ethanai|yathanai|yathnay|evvalavu|evalavu|yawalavu|yavvalavu)\b/i,
    /\b(?:kadan|kadana|kadanai)\b/i,
    /\b(?:naat?k(?:al|el)|nat?k(?:al|el))\b/i,
    /\b(?:ulladu|ulladhu|ullathu|irukku|iruka)\b/i,
    /\b(?:solunga|sollunga|venum|illa|illai|eppadi|epdi)\b/i
  ];
  if (tamilHints.filter(pattern => pattern.test(normalized)).length >= 2) return 'Tamil';
  if (!/[a-z]/i.test(transcript)) return 'English';
  const francCode = await detectWithFranc(transcript);
  if (francCode === 'tam') return 'Tamil';

  try {
    const raw = await askModel(
      `Classify the language actually spoken in this voice transcript. This application supports Tamil and English only. Return Tamil for Tamil speech, including code-switched Tamil-English or Tamil rendered with inaccurate Latin spellings; return English only for English speech. Do not trust the speech recognizer or statistical detector by itself. Tamil may be romanized or garbled; for example, "Enakka yathnay nártkel leave ulladu" and "Nirovandudthin kadan, yawalavu" are Tamil speech. The statistical detector returned "${francCode}" and the speech recognizer reported "${transcriptionLanguageHint || 'unknown'}"; either may be wrong. Return only JSON: {"language":"Tamil"} or {"language":"English"}.\nTRANSCRIPT: ${transcript}`,
      { type: 'object', properties: { language: { type: 'string', enum: ['Tamil', 'English'] } }, required: ['language'] },
      512
    );
    const detected = JSON.parse(raw).language;
    if (detected === 'Tamil' || detected === 'English') return detected;
  } catch (err) {
    console.warn('Voice language detection unavailable:', err.message);
  }
  if (/^(?:ta|tam|tamil)$/i.test(String(transcriptionLanguageHint || ''))) return 'Tamil';
  return languageFromFranc(francCode) || 'English';
}

async function detectResponseLanguage(question, languageHint) {
  const language = String(languageHint || '').toLowerCase();
  if (language.startsWith('ta') || language.includes('tamil') || /[\u0B80-\u0BFF]/u.test(question)) return 'Tamil';
  if (language.startsWith('hi') || language.includes('hindi') || /[\u0900-\u097F]/u.test(question)) return 'Hindi';
  const normalizedQuestion = question.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const tamilTransliterationHints = [
    /\b(?:enak(?:ku|ka)|ennaku|ungal(?:ukku)?|unga)\b/i,
    /\b(?:ethanai|yethanai|yathanai|yathnay|evlo|evvalavu|evalavu|yawalavu|yavvalavu)\b/i,
    /\b(?:kadan|kadana|kadanai)\b/i,
    /\b(?:naat?k(?:al|el)|nat?k(?:al|el))\b/i,
    /\b(?:ulladu|ulladhu|ullathu|irukku|iruka|irukkirathu)\b/i,
    /\b(?:solunga|sollunga|sollu|venum|venuma|illa|illai|eppadi|epdi|enna|ennanga)\b/i
  ];
  const tamilHintCount = tamilTransliterationHints.filter(pattern => pattern.test(normalizedQuestion)).length;
  if (tamilHintCount >= 2) return 'Tamil';
  const francCode = await detectWithFranc(question);
  const francLanguage = languageFromFranc(francCode);
  if (francLanguage === 'Tamil' || francLanguage === 'Hindi') return francLanguage;
  // Latin-script Tamil can be misclassified by statistical language detection.
  const shouldAskModel = /[a-z]/i.test(question) && question.trim().length >= 4;
  if (shouldAskModel) {
    try {
      const raw = await askModel(
        `Identify the language the user is asking in. Recognize Tamil and Hindi written in native scripts or phonetically with Latin letters, including inaccurate speech-recognition spellings and mixed-language speech. "Enakka yathnay nártkel leave ulladu" and "Nirovandudthin kadan, yawalavu" are Tamil; "enakku", "enna", "epdi", "eppadi", "irukku", and "solunga" are common Tamil transliterations. Hindi examples include "kaise", "kya", "hai", and "batao". The statistical detector returned "${francCode}" and voice metadata guessed "${language || 'none'}"; these can be wrong, especially for transliterated Tamil. Classify the actual language, not the script or spelling alone. If the user mainly speaks English, choose English. Return only JSON: {"language":"Tamil"}, {"language":"Hindi"}, or {"language":"English"}. Do not answer or translate.\nQUESTION: ${question}`,
        { type: 'object', properties: { language: { type: 'string', enum: ['Tamil', 'Hindi', 'English'] } }, required: ['language'] },
        512
      );
      const detected = JSON.parse(raw).language;
      if (['Tamil', 'Hindi', 'English'].includes(detected)) return detected;
    } catch (err) {
      if (err.status === 429) throw err;
      console.warn('Question language detection unavailable:', err.message);
    }
  }
  return francLanguage || 'English';
}

function compactRowsForPrompt(rows, maxRows = 20, maxChars = 4500) {
  const compact = [];
  for (const row of rows.slice(0, maxRows)) {
    const item = Object.fromEntries(Object.entries(row).map(([key, value]) => [
      key,
      value instanceof Date ? value.toISOString() : typeof value === 'string' ? value.slice(0, 120) : value == null || typeof value === 'number' || typeof value === 'boolean' ? value : String(value).slice(0, 120)
    ]));
    if (JSON.stringify([...compact, item]).length > maxChars) break;
    compact.push(item);
  }
  return compact;
}

app.post('/api/chat', async (req, res) => {
  const question = String(req.body?.message || '').trim();
  const userRole = ['admin', 'management', 'user'].includes(req.body?.role) ? req.body.role : 'user';
  if (!question || question.length > 2000) return res.status(400).json({ error: 'Enter a question (up to 2,000 characters).' });
  let responseLanguage;
  try {
    responseLanguage = await detectResponseLanguage(question, req.body?.detectedLanguage);
  } catch (err) {
    if (err.status === 429) return res.status(429).json({ error: err.message });
    throw err;
  }
  let displayQuestion = question;
  if (responseLanguage === 'Tamil' && !/[\u0B80-\u0BFF]/u.test(question)) {
    try {
      displayQuestion = await convertTamilTranscriptToScript(question);
    } catch (conversionError) {
      console.warn('Tamil question conversion unavailable:', conversionError.message);
    }
  }
  const jobId = String(req.body?.jobId || '');
  const chatJob = { phase: 'documents' };
  if (jobId) chatJobs.set(jobId, chatJob);

  let documentSources = [];
  let sqlStatement = null;
  let rows = [];
  let sqlError = '';
  let searchQuestion = displayQuestion;
  if (responseLanguage !== 'English') {
    chatJob.phase = 'translating';
    try { searchQuestion = await translateQuestionToEnglish(displayQuestion, responseLanguage); }
    catch (err) {
      if (err.status === 429) {
        chatJob.phase = 'failed';
        setTimeout(() => chatJobs.delete(jobId), 60000).unref();
        return res.status(429).json({ error: err.message });
      }
      console.warn('Question translation unavailable:', err.message);
    }
  }

  try {
    const queryTexts = [...new Set([searchQuestion, displayQuestion])];
    const namespacePath = `/namespaces/${encodeURIComponent(pineconeNamespace)}/documents/search`;
    const results = await Promise.all(queryTexts.map(query => pineconeData(namespacePath, {
      top_k: 8,
      score_by: [{ type: 'embed', fields: ['chunk_text'], query }],
      include_fields: ['chunk_text', 'filename', 'fileId', 'chunkIndex', 'uploadedAt', 'expiresAt', 'approved', 'accessRole']
    })));
    const uniqueSources = new Map();
    for (const match of results.flatMap(result => result.matches || [])) {
      const content = String(match.chunk_text || '').trim();
      const expiryTime = match.expiresAt ? Date.parse(match.expiresAt) : Infinity;
      if (!content || match.approved !== true || expiryTime <= Date.now()) continue;
      const relevance = Number(match.score || 0);
      if (match.accessRole === 'management' && !['admin', 'management'].includes(userRole)) continue;
      if (!uniqueSources.has(content)) uniqueSources.set(content, { filename: match.filename || 'uploaded document', text: content, score: relevance });
    }
    documentSources = [...uniqueSources.values()].sort((a, b) => b.score - a.score).slice(0, 4);
  } catch (err) {
    if (!/not found|does not exist|404/i.test(err.message || '')) console.warn('Document search unavailable:', err.message);
  }

  chatJob.phase = 'database';
  const wantsDatabase = /(database|sql|table|records?|rows?|MES|HMI|count|latest results)/i.test(displayQuestion + ' ' + searchQuestion);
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
        const schemaText = relevantSchema.slice(0, 120).map(c => `[${c.TABLE_SCHEMA}].[${c.TABLE_NAME}].[${c.COLUMN_NAME}] (${c.DATA_TYPE})`).join('\n');
        let queryError = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          const sqlPrompt = `You answer the user's database question by writing exactly one SQL Server SELECT query. Understand the user's original question in Tamil or English; the English search translation is context only. Return only JSON with a string property sql. The value must start with SELECT, with no Markdown or explanation. Use only these available columns. Use the user's meaning to select the right fields and filters; do not require the user to name tables. Never modify data. Use TOP (100), maximum 500 rows. Do not use comments or semicolons. For date-wise counts, group by CONVERT(date, the date/logdate column), return date and COUNT_BIG(*), ordered by date. If the schema cannot answer the request, return {"sql":""}.\nORIGINAL QUESTION: ${displayQuestion}\nENGLISH SEARCH TRANSLATION: ${searchQuestion}\nAVAILABLE SCHEMA:\n${schemaText}${queryError ? `\nPREVIOUS QUERY ERROR: ${queryError}\nRevise the query to fix this error.` : ''}`;
          const generated = await askModel(sqlPrompt, { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] }, 350);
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
    if (err.status === 429) {
      chatJob.phase = 'failed';
      setTimeout(() => chatJobs.delete(jobId), 60000).unref();
      return res.status(429).json({ error: err.message });
    }
    sqlError = err.name === 'AbortError' || err.name === 'TimeoutError' ? 'Groq took too long to respond.' : err.code === 'ECONNREFUSED' || err.code === 'ETIMEOUT' ? 'Could not connect to SQL Server.' : err.message || 'Database lookup failed.';
    console.warn('SQL lookup unavailable:', sqlError);
  }
  }

  chatJob.phase = 'generating';
  if (!documentSources.length && !sqlStatement) {
    chatJob.phase = 'complete';
    setTimeout(() => chatJobs.delete(jobId), 60000).unref();
    const notFound = responseLanguage === 'Tamil'
      ? 'ஆவணங்களில் தகவல் கிடைக்கவில்லை.'
      : 'Information not found in the documents.';
    return res.status(200).json({ question: displayQuestion, answer: notFound, rows: [], sql: null });
  }

  try {
    const documentText = documentSources.map((source, index) => `[Document ${index + 1}: ${source.filename}]\n${source.text.slice(0, 1200)}`).join('\n\n');
    const compactRows = compactRowsForPrompt(rows);
    const context = `UPLOADED DOCUMENT EXCERPTS:
${documentText || '(No relevant excerpts found.)'}
DATABASE ROWS (${rows.length} total, ${compactRows.length} shown):
${JSON.stringify(compactRows)}`;
    const languageInstruction = responseLanguage === 'Tamil'
      ? 'Understand the original Tamil question. Answer in natural Tamil without translating unnecessarily. Keep technical terms, table names, and identifiers in English where appropriate.'
      : `Answer in ${responseLanguage}; keep it clear and concise.`;
    const summaryPrompt = `Answer using only the context below. Don't invent details. If the answer is missing, say "Information not found in the documents." in English, or give the equivalent in ${responseLanguage}. Mention a source filename when available. ${languageInstruction}

Context:
${context}

Question:
${displayQuestion}

Answer:`;
    const answer = await askModel(summaryPrompt, undefined, 800);
    chatJob.phase = 'complete';
    setTimeout(() => chatJobs.delete(jobId), 60000).unref();
    const fallbackAnswer = responseLanguage === 'Tamil'
      ? 'கிடைத்த தகவல்களின் அடிப்படையில் பதிலை உருவாக்க முடியவில்லை.'
      : 'I could not form an answer from the available sources.';
    res.json({ question: displayQuestion, answer: normalizeAnswer(answer) || fallbackAnswer, rows: rows.slice(0, 100), sql: sqlStatement });
  } catch (err) {
    chatJob.phase = 'failed';
    setTimeout(() => chatJobs.delete(jobId), 60000).unref();
    console.error('Chat response failed:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Could not generate an answer.' });
  }
});

const port = Number(process.env.PORT || 3000);
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(clientDist, 'index.html'), err => { if (err) next(); });
});
app.listen(port, () => console.log(`SQL Chat is running at http://localhost:${port}`));





