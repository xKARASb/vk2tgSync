import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "webapp/dist/**", "node_modules/**", "data/**"],
  },
  {
    files: ["src/**/*.ts", "webapp/**/*.ts", "webapp/**/*.tsx"],
    extends: [eslint.configs.recommended, ...tseslint.configs.recommended],
  },
);
