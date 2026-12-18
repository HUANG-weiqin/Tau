// todo：见 goal.ts。
import { readArgs, run, tauEnv } from "./common.ts";
import { todo } from "./goal.ts";

if (import.meta.main) {
  run(async () => {
    const { proc, pipe } = tauEnv();
    console.log(await todo(await readArgs(), { proc, pipe }));
  });
}
