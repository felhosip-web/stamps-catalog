import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const versionFilePath = path.resolve(rootDir, 'version.js');

function collectFilesPosix(dirPath: string, baseDir: string = dirPath): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesPosix(full, baseDir));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      results.push(rel);
    }
  }
  return results.sort();
}

export default defineConfig(() => {
  const buildAppVersion = process.env.APP_VERSION ? String(process.env.APP_VERSION).trim() : '';

  return {
    base: './',
    build: {
      assetsInlineLimit: 0
    },
    plugins: [
      {
        name: 'copy-pwa-static-assets',
        apply: 'build',
        transform(code: string, id: string): string | null {
          if (buildAppVersion && path.resolve(id.split('?')[0]) === versionFilePath) {
            return code.replaceAll('__APP_VERSION__', buildAppVersion);
          }
          return null;
        },
        closeBundle(error?: Error): void {
          if (error) return;
          const distDir = path.resolve(rootDir, 'dist');
          if (!fs.existsSync(distDir)) return;

          const assetsDir = path.resolve(distDir, 'assets');
          const builtAssets = collectFilesPosix(assetsDir).map((rel: string) => `./assets/${rel}`);
          const hasWorkerAsset = builtAssets.some((p: string) => /^\.\/assets\/zip-worker-.*\.js$/.test(p));
          if (!hasWorkerAsset) {
            throw new Error('Vite build did not emit bundled zip-worker-*.js under dist/assets/.');
          }

          for (const file of ['manifest.json', 'version.js']) {
            const src = path.resolve(rootDir, file);
            if (fs.existsSync(src)) {
              let content = fs.readFileSync(src, 'utf8');
              if (file === 'version.js' && buildAppVersion) {
                content = content.replaceAll('__APP_VERSION__', buildAppVersion);
              }
              fs.writeFileSync(path.resolve(distDir, file), content, 'utf8');
            }
          }

          const swSrcPath = path.resolve(rootDir, 'service-worker.js');
          if (fs.existsSync(swSrcPath)) {
            const prodAppShell = Array.from(
              new Set([
                './',
                './index.html',
                ...builtAssets,
                './version.js',
                './manifest.json',
                './icons/icon.svg',
                './icons/icon-192.png',
                './icons/icon-512.png',
                './icons/icon-maskable-512.png',
                './icons/apple-touch-icon.png'
              ])
            );
            let swContent = fs.readFileSync(swSrcPath, 'utf8');
            const replacedShell = `const APP_SHELL = ${JSON.stringify(prodAppShell, null, 2)};`;
            if (!/const APP_SHELL = \[[\s\S]*?\];/.test(swContent)) {
              throw new Error('Could not locate APP_SHELL array inside service-worker.js.');
            }
            swContent = swContent.replace(/const APP_SHELL = \[[\s\S]*?\];/, replacedShell);
            if (buildAppVersion) {
              swContent = swContent.replaceAll('__APP_VERSION__', buildAppVersion);
            }
            fs.writeFileSync(path.resolve(distDir, 'service-worker.js'), swContent, 'utf8');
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
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {}
    }
  };
});
