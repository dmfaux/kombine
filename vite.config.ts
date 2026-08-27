import basicSsl from "@vitejs/plugin-basic-ssl";
import { defineConfig } from "vite";

/**
 * AudioWorklet is gated behind a secure context. `localhost` gets a free pass
 * over plain HTTP, so ordinary desktop development needs no certificate — but a
 * LAN address does not, and testing on a real iPad at http://192.168.x.x leaves
 * `ctx.audioWorklet` undefined and nothing plays.
 *
 * So HTTPS is opt-in by mode: `npm run dev` stays certificate-free for
 * localhost, and `npm run dev:device` serves the same app over TLS for
 * on-device testing (iOS asks you to trust the certificate once per origin).
 */
export default defineConfig(({ mode }) => ({
  base: "./",
  plugins: mode === "device" ? [basicSsl({ name: "kombine" })] : [],
  server: { host: true, port: 5173 },
  preview: { host: true, port: 4173 },
  build: { target: "es2022", assetsInlineLimit: 0 },
}));
