import { unified } from "@astrojs/markdown-remark";
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { sections } from "./src/navigation.ts";

import { docsSubstitutions, versions } from "./versions.mjs";
const site = process.env.TERROIR_DOCS_SITE?.replace(/\/$/, "") || undefined;
const base = site ? new URL(site).pathname.replace(/\/$/, "") : "";
export default defineConfig({
  site: site && new URL(site).origin,
  base: base || "/",
  redirects: { "/docs": `${base}/start/install/` },
  markdown: {
    processor: unified({
      remarkPlugins: [[docsSubstitutions, { site: site && site + "/llms.txt", base }]],
    }),
  },
  server: { host: "127.0.0.1", port: Number(process.env.PORT || 4321) },
  vite: {
    build: { license: { fileName: "THIRD-PARTY-NOTICES.md" } },
    define: { __DOC_VERSIONS__: JSON.stringify(versions) },
    server: { strictPort: true },
  },
  devToolbar: { enabled: false },
  integrations: [
    starlight({
      title: "Terroir",
      description: "Install, run and maintain a self-hosted Terraform service on Cloudflare.",
      favicon: "/mark.svg",
      head: [{ tag: "meta", attrs: { property: "og:locale", content: "en_US" } }],
      social: [
        { icon: "github", label: "Terroir on GitHub", href: "https://github.com/neekolas/terroir" },
      ],
      components: {
        Head: "./src/components/Head.astro",
        Hero: "./src/components/Hero.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
        PageTitle: "./src/components/PageTitle.astro",
      },
      customCss: ["./src/styles/site.css"],
      expressiveCode: {
        themes: ["github-dark-default", "github-light-default"],
        defaultProps: { wrap: true },
        styleOverrides: { borderRadius: "0.625rem" },
      },
      sidebar: sections,
    }),
  ],
});
