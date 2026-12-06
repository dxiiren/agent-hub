# Tasks 002 (frozen)
T1 localWorktree + fallback in createWorktree (R1,R2) - tests in worktree-create.test.mjs
T2 gate max 4 / env (R3) - test
T3 spool job wt.own + local cleanup (R4) - test in guards/route-cleanup
T4 batched workspace ls in drainSpool (R5) - test
T5 baseline live timing (10 parallel, current code) - results in report
T6 after live timing with T1-T4 - results in report
T7 .110 Qwen under load re-test; raise its start timeout only if still failing, to a measured value
T8 full `npm test`, PR with raw lines
