import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist/client",
    license: { fileName: "THIRD-PARTY-NOTICES.md" },
    rolldownOptions: {
      // Pure client SPA: third-party React libraries emit "use client" directives
      // that have no effect when bundled for the browser.
      checks: { moduleLevelDirective: false },
      output: {
        codeSplitting: {
          groups: [
            { name: "react", test: /node_modules\/(react|react-dom|scheduler)\//, priority: 2 },
            { name: "data", test: /node_modules\/@tanstack\/(db|react-db)\// },
          ],
        },
      },
    },
  },
});
