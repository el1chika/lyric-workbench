import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const root = fileURLToPath(new URL('.', import.meta.url));
const deny = ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', 'data', '**/data/**'];
let publicDir: false | undefined;
if (process.env.LYRIC_DATA_DIR) {
  const directory = path.resolve(process.env.LYRIC_DATA_DIR);
  const relative = path.relative(root, directory);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
    const pattern = directory.split(path.sep).join('/').replace(/([*?()[\]{}!+@])/g, '\\$1');
    deny.push(pattern, `${pattern}/**`);
    // Vite's publicDir deliberately bypasses fs.deny and is copied into builds.
    if (!relative || /^public(?:[/\\]|$)/i.test(relative)) publicDir = false;
  }
}

export default defineConfig({
  plugins: [react()],
  publicDir,
  server: {
    port: 5173,
    fs: { deny },
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${process.env.PORT || '3210'}`,
        changeOrigin: true
      }
    }
  }
});
