import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
	root: fileURLToPath(new URL(".", import.meta.url)),
	plugins: [react(), tailwindcss()],
	server: { host: "127.0.0.1", port: 3418, strictPort: true, proxy: { "/cheat-api": "http://127.0.0.1:3417" } },
	build: { rollupOptions: { input: fileURLToPath(new URL("./cheat-sheet.html", import.meta.url)) } },
});
