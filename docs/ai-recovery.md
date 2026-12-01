# AI outages and incomplete reports

The Action uses only the model selected by the user. HTTP 429 and 5xx responses
receive up to three retries (four attempts total) with exponential backoff and
jitter. HTTP 429 starts with a longer delay; HTTP 5xx starts around one second. It never
switches models or providers. Other errors are reported without additional retries.

Each SonarCloud API request also gets up to four attempts for transient network,
HTTP 429, and 5xx failures, using exponential backoff with jitter. Sonar task
completion polling remains separate: it checks up to 15 times with a randomized
interval around five seconds between pending checks. Non-transient HTTP errors
are not retried.

AI requests have no Action-defined timeout or shared retry deadline. A pending
request waits for a response until canceled or ended by the provider/platform.
The generated `generate` job omits a custom `timeout-minutes` value and uses
GitHub Actions limits. Test execution, scanning and reporting keep their separate
limits. This does not promise an unlimited GitHub Actions run.

Legacy inputs `ai_timeout_seconds` and `ai_fallback_models` are accepted but ignored
for compatibility with older workflow files. The web installer emits neither input
and no longer reads the `AI_FALLBACK_MODELS` repository variable.

Unavailable AI remains an incomplete check after both attempts fail. It is never
reported as a clean review. Coverage without actual test execution and measurement
is shown as unavailable; measured coverage below its threshold still fails.
Sonar scan errors remain distinct from a failed Sonar quality gate. Scanner
metadata uses an absolute `${{ github.workspace }}/.scannerwork/report-task.txt`
path in current generated workflows.

Existing installations must update the pinned Action and workflow to use these
changes; rerunning an old pinned version keeps its old timeout/retry behavior.
