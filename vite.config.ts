import { defineConfig } from "vite";

export default defineConfig({
  optimizeDeps: {
    exclude: ["@yume-chan/scrcpy-decoder-tinyh264"],
    include: [
      "@yume-chan/scrcpy-decoder-tinyh264 > yuv-buffer",
      "@yume-chan/scrcpy-decoder-tinyh264 > yuv-canvas",
    ],
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
