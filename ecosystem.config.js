// ecosystem.config.js
module.exports = {
  apps: [
    {
      name: "ibrahim-backend",
      script: "src/index.js", // adjust to real entry
      interpreter: "/home/ubuntu/.nvm/versions/node/v22.15.0/bin/node", // from `nvm which 22`
      env: { NODE_ENV: "production" },
    },
  ],
};
