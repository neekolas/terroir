import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { sections } from "./src/navigation.ts";

export default defineConfig({
  site: process.env.TERROIR_DOCS_SITE,
  server: { host: "127.0.0.1", port: Number(process.env.PORT || 4321) },
  vite: { server: { strictPort: true } },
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
