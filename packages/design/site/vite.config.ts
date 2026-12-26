import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** The public page of Pier's design (T-1974). Its files name each other by relative paths, so it works at any address. */
export default defineConfig({ base: "./", plugins: [react(), tailwindcss()] });
