import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist/client",
    rolldownOptions: {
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
