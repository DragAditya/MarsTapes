# MarsTapes · Pro Receipt

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/DragAditya/MarsTapes)

Receipt maker for Mars Enterprise. Fill in the customer and the line items, and it works out the
totals and the amount in words. You can then print the receipt, save it as a PDF or image, or share it
on WhatsApp.

## Two ways to run it

**Browser only** (the default). Everything is saved in the browser's localStorage. There's no
login and no server. Use Settings → Data & Backup to export a copy now and then.

```bash
npm install
npm run dev        # http://localhost:3000
```

**With the server** (`server/`). Every receipt, its edit history and its payments (received, how
it was paid, balance due) are stored in PostgreSQL behind a login. Set `VITE_USE_BACKEND=true` in
`.env.local` and follow [server/README.md](server/README.md). It can run for free: page on
Netlify, API on Render, database on Neon, encrypted backups on Google Drive. The step-by-step guide
is in that file.

## Stack

React 19, TypeScript, Vite, Tailwind. Server: Express 5, PostgreSQL, zod.
