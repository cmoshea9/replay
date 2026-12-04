import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// base "./" makes the site work at any address:
// replaysports.dev (Cloudflare) and cmoshea9.github.io/replay (GitHub Pages backup).
export default defineConfig({
  plugins: [react()],
  base: "./",
});
