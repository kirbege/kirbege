import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { aiPromptsPlugin } from './src/ai-prompts';
import { changelogPlugin } from './src/changelog';
import { pageNavPlugin } from './src/page-nav';
import { providerMatrixPlugin } from './src/provider-matrix';
import { pages } from './src/pages';
import { seoPlugin } from './src/seo';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  // The changelog and the AI prompts come before page-nav, which lists the sections they add.
  plugins: [providerMatrixPlugin(), changelogPlugin(), aiPromptsPlugin(), pageNavPlugin(), seoPlugin(pages)],
  // Use workspace sources directly so the site always runs the same engine as the CLI.
  resolve: {
    alias: {
      '@kirbege/core/browser': here('../../packages/core/src/browser.ts'),
      '@kirbege/pricing-engine': here('../../packages/pricing-engine/src/index.ts'),
    },
  },
  build: {
    // 404.html is built but is not a page of the site: no sitemap entry, noindex. Cloudflare Pages serves it, with
    // status 404, for every address that has no file; without it, every unknown address would answer with the home
    // page and status 200 (a "soft 404" to search engines).
    rollupOptions: { input: { ...pages, notFound: here('404.html') } },
  },
  // allowedHosts: lets a temporary Cloudflare quick tunnel reach the dev server (for phone testing).
  server: { host: '127.0.0.1', port: 5173, strictPort: false, allowedHosts: ['.trycloudflare.com'] },
});
