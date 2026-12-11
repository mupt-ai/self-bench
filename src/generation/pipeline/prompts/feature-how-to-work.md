# How to Work

- verify is the test harness: it compiles the task and runs the real image build, smoke, nop, and oracle checks. Don't install dependencies or run test suites in this sandbox; read code and git history instead.
- Read several files per tool call. Keep reasoning short.
- Build gold.patch from the PRs first, then draft the other files, call verify, fix what the report names, repeat. You have {{verifyBudget}} verify calls this round (round {{round}} of {{rounds}}).
- verify ends your turn. Its report arrives as your next message; the repository is re-cloned and /work/task restored, but anything else you changed is gone, your reference branch included: gold.patch is what carries it.
- Green: your task is submitted for review automatically. Out of calls: submit your best draft anyway.
- If the feature can't be a fair task, explain why and stop.
