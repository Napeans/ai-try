# Database Chat

React + Vite frontend with an Express API for asking natural-language questions about SQL Server data through Ollama.

## Requirements

- Node.js 20.19+ or 22.12+
- SQL Server credentials in `.env` (copy `.env.example` to get started)
- Ollama running locally with the configured model available
- Chroma running locally at the configured `CHROMA_URL` (default: `http://127.0.0.1:8000`)

## Run in development

```sh
npm install
npm run dev
```

Open `http://localhost:5173`. Vite serves the React app and proxies `/api` requests to the Express API on port 3000. The API stays running while you edit the frontend; restart the dev command after changing `server.js`.

Use **Upload documents** to index PDF, DOCX, TXT, and Markdown files in Chroma. Files are limited to 10 MB each and 10 per upload. The server extracts text, splits it into overlapping chunks, and stores the chunks in the `uploaded_documents` collection by default. Set `CHROMA_COLLECTION` to use another collection. Chroma's default local embedding model may download on the first upload.

## Build and run

```sh
npm run build
npm start
```

Open `http://localhost:3000`. Express serves the built React app from `dist/` and provides `/api/health` and `/api/chat`.
