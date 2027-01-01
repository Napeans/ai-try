# Project 4: Database Chat and Document Search

## Overview

This project is a React and Vite web application with an Express API. It lets users ask questions about SQL Server data and uploaded documents. Groq powers chat responses and voice transcription, while Pinecone stores searchable document chunks.

The interface includes role selection (Admin, Management, and User), chat answers with optional SQL and result rows, microphone input, and document management. Admins and Management users can upload documents. Admins can approve or revoke document approval.

## Technology

- React 18 and Vite 7 for the frontend
- Express 4 for the API and production static file serving
- Microsoft SQL Server through `mssql`
- Groq API for language model responses and audio transcription
- Pinecone for document indexing and retrieval
- `pdf-parse` and `mammoth` for PDF and DOCX text extraction

## Requirements

- Node.js 20.19+ or 22.12+
- Access to a SQL Server database
- A Groq API key
- A Pinecone API key and an index configured for integrated text embedding with a `chunk_text` field

## Configuration

Copy `.env.example` to `.env` and set the values for your environment:

| Variable | Purpose |
| --- | --- |
| `DB_SERVER` | SQL Server host or instance |
| `DB_NAME` | Database name |
| `DB_USER` / `DB_PASSWORD` | SQL Server credentials |
| `DB_ENCRYPT` | Enable encrypted SQL Server connections |
| `DB_TRUST_CERT` | Whether to trust the SQL Server certificate |
| `GROQ_API_KEY` | Groq API key |
| `GROQ_MODEL` | Groq chat model (defaults to `openai/gpt-oss-120b` in the server) |
| `AI_TIMEOUT_MS` | AI request timeout in milliseconds |
| `PINECONE_API_KEY` | Pinecone API key |
| `PINECONE_INDEX` | Pinecone index name; defaults to `uploaded-documents` |
| `PINECONE_NAMESPACE` | Pinecone namespace; defaults to `__default__` |
| `PORT` | Express port; defaults to `3000` |

Keep `.env` private and do not commit live credentials.

## Run locally

Install dependencies and start the development frontend and API:

```sh
npm install
npm run dev
```

Open `http://localhost:5173`. Vite proxies `/api` requests to Express on port 3000.

To build and run the production app:

```sh
npm run build
npm start
```

Open `http://localhost:3000`. Express serves the built frontend from `dist/`.

## Document uploads

Upload PDF, DOCX, TXT, or Markdown files. Each file can be up to 10 MB, with up to 10 files per upload. The server extracts text, splits it into overlapping chunks, and indexes those chunks in the configured Pinecone index and namespace. Documents can be assigned an optional expiration date and made available to all roles or Management only. New documents require Admin approval before they are available to chat. Admin and Management roles can retrieve Management-only documents; User role searches exclude them.

## API routes

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Check API, SQL Server, and model configuration |
| `GET` | `/api/vectors/health` | Check Pinecone connectivity |
| `POST` | `/api/chat` | Ask a question about data and documents |
| `GET` | `/api/chat/progress/:id` | Read chat progress |
| `POST` | `/api/audio/transcribe` | Transcribe a recorded question through Groq |
| `POST` | `/api/documents/upload` | Upload and index documents |
| `GET` | `/api/documents/upload-progress/:id` | Read document upload progress |
| `GET` | `/api/documents` | List indexed documents |
| `PATCH` | `/api/documents/:fileId/approval` | Approve or revoke a document (Admin role required) |
| `DELETE` | `/api/documents/:fileId` | Delete a document and its indexed chunks |

## Project files

- `server.js` — Express API, SQL Server access, Groq integration, and Pinecone document operations
- `src/App.jsx` — Login, chat, and role-based app interface
- `src/UploadPage.jsx` — Document upload and management interface
- `src/styles.css`, `src/upload-layout.css`, and `src/code-block.css` — UI styling
- `vite.config.js` — Vite configuration and development API proxy
- `.env.example` — Environment variable template
