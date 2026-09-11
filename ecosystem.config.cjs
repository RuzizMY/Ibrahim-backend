// pm2 config. Usage on server:
//   npm ci && npm run build
//   pm2 start ecosystem.config.cjs
//   pm2 save
// Note: .cjs because package.json has "type": "module".
const NODE = "/home/ubuntu/.nvm/versions/node/v22.15.0/bin/node"; // from `nvm which 22`

module.exports = {
  apps: [
    {
      name: "ibrahim-api",
      script: "dist/server.js",
      interpreter: NODE,
      env: { NODE_ENV: "production" },
      max_memory_restart: "1G",
    },
    {
      name: "ibrahim-worker",
      script: "dist/worker.js",
      interpreter: NODE,
      env: { NODE_ENV: "production" },
      max_memory_restart: "1G",
    },
  ],
};
