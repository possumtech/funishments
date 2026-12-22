import Config from "../src/Config.ts";
import Funishments from "../src/Funishments.ts";
import { startTestPlurnkDaemon } from "../test/helpers/plurnkDaemon.ts";

const timeZone = process.env.FUNISHMENTS_TIME_ZONE?.trim() || "UTC";
const plurnkDaemon = await startTestPlurnkDaemon({ timeZone });

const config = Config.from({
  ...process.env,
  NODE_ENV: "test",
  FUNISHMENTS_PLURNK_URL: plurnkDaemon.url,
  FUNISHMENTS_PLURNK_CWD: plurnkDaemon.stateRoot,
});
const funishments = new Funishments(config);
await funishments.start();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; closing Funishments test server and Plurnk daemon.`);
  try {
    await funishments.close();
  } finally {
    await plurnkDaemon.stop();
  }
  process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown(signal).catch((error) => {
      console.error(error);
      process.exit(1);
    });
  });
}
