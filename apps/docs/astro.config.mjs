import { unified } from "@astrojs/markdown-remark";
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { sections } from "./src/navigation.ts";

const site = process.env.TERROIR_DOCS_SITE && new URL(process.env.TERROIR_DOCS_SITE);
const base = site ? site.pathname.replace(/\/$/, "") : "";

// Astro prefixes generated routes. The manual also has root-relative Markdown links.
function projectLinks() {
  function visit(node) {
    if (node.url?.startsWith("/") && !node.url.startsWith("//")) node.url = base + node.url;
    node.children?.forEach(visit);
  }
  return visit;
}

export default defineConfig({
  site: site?.origin,
  base: base || "/",
  redirects: { "/docs": `${base}/start/install/` },
  markdown: {
    processor: unified({ remarkPlugins: [projectLinks] }),
  },
  server: { host: "127.0.0.1", port: Number(process.env.PORT || 4321) },
  vite: {
    build: { license: { fileName: "THIRD-PARTY-NOTICES.md" } },
    server: { strictPort: true },
  },
  devToolbar: { enabled: false },
  integrations: [
    starlight({
      title: "Terroir",
      description: "Install, run and maintain a self-hosted Terraform service on Cloudflare.",
      favicon: "/mark.svg",
      social: [
        { icon: "github", label: "Terroir on GitHub", href: "https://github.com/neekolas/terroir" },
      ],
      components: {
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
