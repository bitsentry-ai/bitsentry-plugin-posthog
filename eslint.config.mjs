import { createPluginEslintConfig } from "@bitsentry/plugin-sdk/eslint";

export default createPluginEslintConfig({
  tsconfigRootDir: import.meta.dirname,
});
