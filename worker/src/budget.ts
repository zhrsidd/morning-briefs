import { ApiError } from "./http";

/** Free plan allows 50 external subrequests per invocation; stop ourselves before the platform kills the run. */
export class Budget {
  private used = 0;
  constructor(private readonly limit = 44) {}
  spend = (): void => {
    if (++this.used > this.limit) throw new ApiError("quota", "subrequest budget for this invocation exhausted; resuming next tick");
  };
  get count() { return this.used; }
}
