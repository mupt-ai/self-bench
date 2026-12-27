/** Help for the Tasks and Evaluate commands. */

import { B, DATASET_SCOPE, type Group, RELEASE_SCOPE, S, WAIT, WRITER_FLAGS } from "./help-spec.js";

export const TASKS: Group = {
  title: "Tasks",
  nouns: [
    {
      name: "task",
      summary: "Create, review, fix, and inspect tasks",
      long: "Create, review, fix, and inspect tasks. TASK is RUN_ID/TASK_ID, as `task list` prints it.\nOnly approved tasks are evaluated.",
      verbs: [
        {
          name: "list",
          args: `${B} | ${DATASET_SCOPE}`,
          summary: "List tasks",
          flags: [["--state STATE", "needs_review, accepted, rejected, in_progress, or failed"]],
        },
        {
          name: "create",
          args: `${B} (--pr NUMBER|URL | --title TEXT --description TEXT)`,
          summary: "Write a task from a merged PR or from your description",
          flags: [
            ["--pr NUMBER|URL", "a merged pull request (Repo Benchmarks)"],
            ["--title TEXT", "a custom task's title (Custom Benchmarks)"],
            ["--description TEXT", "what it should test (or --description-file FILE)"],
            ["--greenfield", "the agent builds an app from nothing (Custom Benchmarks)"],
            ["--difficulty LEVEL", "easy, medium, or hard"],
            ["--attach FILE", "a file for the writer to use (repeatable)"],
            ...WRITER_FLAGS,
          ],
        },
        {
          name: "feedback",
          args: 'TASK_URL "TEXT"',
          summary: "Steer a task while it generates, or revise it once done",
          long: "The quickest way to fix a task: steer it while it generates, or revise it once done.\nTASK_URL is its page in the app; `OWNER/NAME RUN_ID TASK_ID` names it without one.",
          flags: [
            ["--feedback-file FILE|-", "read the text from a file, or - for stdin"],
            ["--from-audit", "send the task's latest fairness audit, after your own text"],
            ...WRITER_FLAGS,
          ],
        },
        {
          name: "show",
          args: `TASK ${B} | TASK_ID ${DATASET_SCOPE}`,
          summary: "Show a generated task or a Harbor task's frozen files",
        },
        {
          name: "replace",
          args: `TASK FILE (${B}) | TASK_ID FILE --import ORG/NAME`,
          summary: "Replace a task from a Harbor .tar.gz",
          flags: [
            [
              "--drop-results",
              "allow removing a replaced task's scores from current results; releases stay unchanged",
            ],
          ],
        },
        { name: "pull", args: `TASK [DIR] ${B}`, summary: "Download its files" },
        {
          name: "revise",
          args: `TASK ${B} (--feedback TEXT | --feedback-file FILE)`,
          summary: "Rewrite a finished task from feedback",
          flags: [["--draft DIR", "your own edits to start from"], ...WRITER_FLAGS],
        },
        {
          name: "steer",
          args: `TASK ${B} (--feedback TEXT | --feedback-file FILE)`,
          summary: "Leave a note its writer reads at its next turn",
        },
        {
          name: "steering",
          args: `TASK ${B}`,
          summary: "List notes sent and the turn that read each",
        },
        {
          name: "set",
          args: `TASK... | --all ${B}`,
          summary: "Change what finished tasks may use: size, time, and sites",
          long: 'Changes the limits in each task\'s task.toml, after printing what will change. Tasks keep\ntheir results; new runs and re-grades use the new limits. Lists replace; "" clears one.',
          flags: [
            ["--cpus N --memory-gb N --disk-gb N", "the sandbox's size"],
            ["--agent-minutes N --test-minutes N", "how long the agent and the tests may take"],
            ["--agent-hosts HOST,HOST", "sites the agent may reach, besides its model's"],
            ["--test-hosts HOST,HOST", "sites the tests may reach"],
            ["--all", "every finished task of the benchmark"],
            ["--dry-run", "only print what would change"],
          ],
        },
        {
          name: "approve",
          args: `TASK ${B}`,
          summary: "Approve a task",
          flags: [["--note TEXT", "why"]],
        },
        {
          name: "reject",
          args: `TASK ${B}`,
          summary: "Reject a task",
          flags: [["--note TEXT", "why"]],
        },
        { name: "unreview", args: `TASK ${B}`, summary: "Clear its review" },
        { name: "cancel", args: `TASK ${B}`, summary: "Stop generating it" },
        { name: "delete", args: `TASK ${B}`, summary: "Delete it" },
        {
          name: "results",
          args: `TASK ${S}`,
          summary: "Every configuration on one task, with failure explanations",
        },
        {
          name: "explain",
          args: `TASK ${S}`,
          summary: "Explain why its failures failed",
          flags: [
            ["--config KEY", "one configuration, as `results` names it"],
            ["--model ID --credential ID", "the model that explains"],
            WAIT,
          ],
        },
        {
          name: "audit",
          args: `TASK ${S} --model ID --credential ID`,
          summary: "Judge whether the task is fair",
          flags: [WAIT],
        },
      ],
    },
  ],
};

export const EVALUATE: Group = {
  title: "Evaluate",
  nouns: [
    {
      name: "run",
      summary: "Run models on a benchmark's approved tasks; one run per model",
      verbs: [
        {
          name: "create",
          args: `${S} --model ID [--model ID ...]`,
          summary: "Run each model on every approved task, as one batch",
          flags: [
            ["--harness AGENT", "the agent harness (repeatable)"],
            ["--thinking LEVEL", "thinking level"],
            ["--credential ID", "a saved model credential"],
            ["--sandbox KIND", "managed, e2b, modal, daytona, vercel, or docker (where allowed)"],
            ["--sandbox-credential ID", "a saved sandbox credential"],
            ["--task TASK", "only these tasks (repeatable)"],
            ["--skip-completed", "skip configurations already run"],
            ["--judge-credential ID", "the credential that explains failures"],
            ["--saved-harness ID", "a saved harness (repeatable)"],
            ["--environment ID", "a Repo Variant (repeatable)"],
            ["--no-baseline", "skip the plain harness when saved ones are given"],
            ["--selection JSON|@FILE", "the whole selection as one object"],
          ],
        },
        { name: "list", args: S, summary: "List runs" },
        { name: "show", args: `ID ${S}`, summary: "Show a run and its trials" },
        { name: "cancel", args: `ID ${S}`, summary: "Cancel a run" },
        { name: "resume", args: `ID ${S}`, summary: "Resume a blocked run after its issue clears" },
        {
          name: "regrade",
          args: `ID ${S}`,
          summary: "Grade saved trial output without rerunning the agent",
          flags: [
            ["--trial N", "only this trial index (repeatable)"],
            ["--current-task", "grade against the current task version"],
            ["--sandbox-credential ID", "grade with a different sandbox credential or provider"],
            ["--judge-credential ID", "use a different judge credential"],
          ],
        },
        {
          name: "import-output",
          args: `ID ${S} --trial N --file PATH=LOCAL --source LABEL`,
          summary: "Supply missing trial output to regrade (workspace admin only)",
          flags: [["--file PATH=LOCAL", "save a local text file as PATH (repeatable)"]],
        },
        {
          name: "fill-costs",
          args: `ID ${S}`,
          summary: "Fill in costs a finished subscription run lacks",
        },
        { name: "delete", args: `ID ${S}`, summary: "Delete a run" },
        {
          name: "purge",
          args: S,
          summary: "Delete the stored files of results hidden by replaced or deleted tasks",
          flags: [["--apply", "delete them; without it, only report what would go"]],
        },
        {
          name: "models",
          args: S,
          summary: "List models a run can use",
          flags: [["--harness AGENT", "list the options a saved harness can set on AGENT"]],
        },
      ],
      nouns: [
        {
          name: "batch",
          summary: "Runs started together by one `run create`",
          verbs: [
            { name: "list", args: S, summary: "List batches" },
            { name: "show", args: `ID ${S}`, summary: "Show a batch's runs" },
            { name: "resume", args: `ID ${S}`, summary: "Start a batch's runs that did not start" },
            { name: "cancel", args: `ID ${S}`, summary: "Cancel a batch's runs" },
          ],
        },
      ],
    },
    {
      name: "harness",
      summary: "Saved agent changes (skills, instructions, options) to compare",
      verbs: [
        { name: "list", summary: "List saved harnesses and what each changes" },
        {
          name: "create",
          args: "--name TEXT",
          summary: "Save a harness",
          flags: [
            ["--agent AGENT", "the agent it changes"],
            ["--skill ORG/REPO[@REF]", "a skill to install (repeatable)"],
            ["--instructions TEXT", "added instructions (or --instructions-file FILE)"],
            ["--option AGENT.OPTION=VALUE|@FILE", "an agent option (repeatable)"],
            ["--subagent-model ID", "a subagent's model"],
            ["--subagent-prompt TEXT", "its prompt (or --subagent-prompt-file FILE)"],
            ["--subagent-credential ID", "its credential"],
            ["--subagent-thinking LEVEL", "its thinking level"],
            ["--body JSON|@FILE", "the whole harness as one object"],
          ],
        },
        {
          name: "update",
          args: "ID",
          summary: "Replace a harness (create's flags); past runs keep theirs",
        },
        { name: "show", args: "ID", summary: "Show a harness" },
        { name: "delete", args: "ID", summary: "Delete a harness" },
      ],
    },
    {
      name: "results",
      args: S,
      summary: "Pass rate and cost per configuration",
      nouns: [
        {
          name: "summary",
          summary: "Model Summaries: how configurations differ",
          verbs: [
            { name: "show", args: S, summary: "Show the latest report" },
            {
              name: "create",
              args: `${S} --model ID --credential ID`,
              summary: "Write a new report",
              flags: [["--config KEY", "only these configurations (repeatable)"], WAIT],
            },
          ],
        },
      ],
    },
    {
      name: "release",
      summary: "Publish results to selfbench.dev",
      verbs: [
        {
          name: "preview",
          args: RELEASE_SCOPE,
          summary: "Show what is public and what results give now",
        },
        {
          name: "publish",
          args: RELEASE_SCOPE,
          summary: "Make the public page match",
          long: "Publishes what is public now, changed only as the flags say, on the preview it just read.",
          flags: [
            ["--add KEY", "make a setting public (repeatable)"],
            ["--remove KEY", "take a setting off (repeatable)"],
            ["--setting KEY", "exactly these settings are public (repeatable)"],
            ["--all-settings", "every setting"],
            ["--update KEY", "give a public setting its new score (repeatable)"],
            ["--update-all", "every changed setting"],
            ["--current-tasks", "score on every task approved now"],
            ["--publish-tasks, --no-publish-tasks", "publish the tasks, or stop"],
            ["--publish-trials, --no-publish-trials", "publish results by task, or stop"],
            ["--publish-summaries, --no-publish-summaries", "publish Model Summaries, or stop"],
            ["--update-summaries", "replace the public summaries with the latest"],
          ],
        },
        { name: "unpublish", args: RELEASE_SCOPE, summary: "Take the page down" },
      ],
    },
  ],
};
