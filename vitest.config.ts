import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "src",
          environment: "node",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        plugins: [react()],
        test: {
          name: "webapp",
          environment: "happy-dom",
          include: ["webapp/**/*.test.ts", "webapp/**/*.test.tsx"],
        },
      },
    ],
  },
});
