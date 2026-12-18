// goal_end：见 goal.ts。
import { readArgs, run, tauEnv } from "./common.ts";
import { goalEnd } from "./goal.ts";

if (import.meta.main) {
  run(async () => {
    const { proc, pipe } = tauEnv();
    console.log(await goalEnd(await readArgs(), { proc, pipe }));
  });
}
