import Config from "./Config.ts";
import Funishments from "./Funishments.ts";

const application = new Funishments(Config.from(process.env));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void application
      .close()
      .then(() => process.exit(0))
      .catch((error) => {
        console.error(error);
        process.exit(1);
      });
  });
}

await application.start();
