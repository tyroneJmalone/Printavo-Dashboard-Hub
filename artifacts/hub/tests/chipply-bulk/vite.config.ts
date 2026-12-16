import config from "../chipply-checks/vite.config";

export default {
  ...config,
  root: import.meta.dirname,
  build: { assetsInlineLimit: 100_000 },
};
