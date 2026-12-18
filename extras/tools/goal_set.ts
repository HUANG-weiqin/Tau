// goal_set：见 goal.ts。
import { readArgs, run, tauEnv } from "./common.ts";
import { goalSet } from "./goal.ts";

if (import.meta.main) {
  run(async () => {
    const { proc, pipe } = tauEnv();
    console.log(await goalSet(await readArgs(), { proc, pipe }));
  });
}
