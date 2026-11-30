# EasyLearn Agent

[简体中文](./README.md)

EasyLearn Agent is a local study assistant for university courses. Ask questions about uploaded lecture notes, archive material in a searchable course Wiki, or turn your readings into a printable exam reference.

## Run locally

Use Node.js 22 (22.13 or a newer 22.x release is recommended), npm, and access to a chat model. PDF export also requires Chrome or Chromium.

```bash
git clone https://github.com/nnnaomisong/EasyLearn_agent.git
cd EasyLearn_agent
npm install
npm run build
npm run server -- --home ./runtime --workspace ./workspace --port 3000
```

1. Open [http://localhost:3000](http://localhost:3000).
2. Go to **Settings → Models**, add a provider and its API key if required, and select a default model.
3. Upload a handout in chat to ask about it. To prepare an exam reference, open **Cheat Sheet** in the sidebar, add PDF, PPTX, or DOCX files, and set the exam scope and page limit. You can revise the Markdown draft and download the PDF once it fits.

Press `Ctrl+C` in the terminal to stop the server. Set `CHEAT_SHEET_CHROME` to point PDF export to a specific browser executable.

## Credits

Maintained by [nnnaomisong](https://github.com/nnnaomisong). EasyLearn Agent uses the runtime and three-layer memory from [Inno Agent](https://github.com/hhyqhh/inno-agent). It adds the Cheat Sheet workflow for exam review. See the [MIT license](./LICENSE).
