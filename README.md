# Database Chat

React + Vite frontend with an Express API for asking natural-language questions about SQL Server data through Ollama.

## Requirements

- Node.js 20.19+ or 22.12+
- SQL Server credentials in `.env` (copy `.env.example` to get started)
- Ollama running locally with the configured model available

## Run in development

```sh
npm install
npm run dev
```

Open `http://localhost:5173`. Vite serves the React app and proxies `/api` requests to the Express API on port 3000. The API stays running while you edit the frontend; restart the dev command after changing `server.js`.

## Build and run

```sh
npm run build
npm start
```

Open `http://localhost:3000`. Express serves the built React app from `dist/` and provides `/api/health` and `/api/chat`.
