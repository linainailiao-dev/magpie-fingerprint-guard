// 独立启动脚本：可在脱离 Magpie GUI 的环境中用 `node serve.mjs` 或 `bun serve.mjs` 运行。
import { startService } from "./lib/server.mjs";

const envPort = Number(process.env.FPGUARD_PORT || process.env.PORT);
const port = Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : undefined;

const svc = await startService({
  port,
  log: (level, message) => {
    console.log(`[${new Date().toISOString()}] [${level}] ${message}`);
  },
});

console.log(`Magpie Fingerprint Guard 已启动：${svc.url}`);

const shutdown = async () => {
  await svc.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
