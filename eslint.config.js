const js = require("@eslint/js");
const globals = require("globals");

const sharedRules = {
  eqeqeq: "error",
  "prefer-const": "error",
  "no-empty": "error"
};

module.exports = [
  {
    ignores: ["node_modules/**", "data/**", "demo/**", ".claude/**"]
  },
  js.configs.recommended,
  {
    files: ["server.js", "reminders.js", "eslint.config.js", "tests/**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: globals.node
    },
    rules: sharedRules
  },
  {
    files: ["app.js", "config.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: {
        ...globals.browser,
        QRCode: "readonly",
        supabase: "readonly"
      }
    },
    rules: sharedRules
  },
  {
    files: ["rules.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: { ...globals.browser, ...globals.node }
    },
    rules: sharedRules
  }
];
