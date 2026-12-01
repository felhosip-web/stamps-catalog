import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(() => {
  return {
    base: './',
    plugins: [
      {
        name: 'copy-pwa-static-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) return;
          const distDir = path.resolve(rootDir, 'dist');
          if (!fs.existsSync(distDir)) return;

          for (const file of ['manifest.json', 'service-worker.js', 'version.js']) {
            const src = path.resolve(rootDir, file);
            if (fs.existsSync(src)) {
              fs.copyFileSync(src, path.resolve(distDir, file));
            }
          }

          const srcIcons = path.resolve(rootDir, 'icons');
          const distIcons = path.resolve(distDir, 'icons');
          if (fs.existsSync(srcIcons)) {
            fs.cpSync(srcIcons, distIcons, { recursive: true, force: true });
          }
        }
      }
    ],
    server: {
      allowedHosts: true as const,
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {}
    }
  };
});
