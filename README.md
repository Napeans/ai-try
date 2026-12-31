# Database Chat

React + Vite frontend with an Express API for asking natural-language questions about SQL Server data through Groq.

## Requirements

- Node.js 20.19+ or 22.12+
- SQL Server credentials in `.env` (copy `.env.example` to get started)
- A Groq API key in `.env` as `GROQ_API_KEY`
- A Pinecone document index with an embedded `chunk_text` field

## Run in development

```sh
npm install
npm run dev
```

Open `http://localhost:5173`. Vite serves the React app and proxies `/api` requests to the Express API on port 3000. The API stays running while you edit the frontend; restart the dev command after changing `server.js`.

Use **Upload documents** to index PDF, DOCX, TXT, and Markdown files in Pinecone. Files are limited to 10 MB each and 10 per upload. The server extracts text, splits it into overlapping chunks, and stores chunks in the Pinecone index set by `PINECONE_INDEX` and namespace set by `PINECONE_NAMESPACE`. Pinecone handles text embedding for a document index configured with a `chunk_text` embedding field. Use an existing index name or create the configured index in Pinecone first.

## Build and run

```sh
npm run build
npm start
```

Open `http://localhost:3000`. Express serves the built React app from `dist/` and provides `/api/health` and `/api/chat`.
