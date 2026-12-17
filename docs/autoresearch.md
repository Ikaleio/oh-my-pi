# Autoresearch

Use `/autoresearch <question>` in a saved, interactive OMP session with the task tool enabled. The question may call for an experiment, source review or derivation. You do not need a Git repository or a benchmark script. Exit plan, vibe, goal (including a paused goal) and loop modes first.

| Command | Effect |
| --- | --- |
| `/autoresearch <question>` | Keep the question verbatim. Main hands off relevant constraints, corrections, observations and material locations from the conversation. A new question cannot overwrite an open project. |
| `/autoresearch` | Inspect the current project, or show usage if there is none. |
| `/autoresearch off` | Pause the project and cancel its work, not other tasks. |
| `/autoresearch resume` | Continue a paused project from its records with a fresh decision. Interrupted commands are not replayed. |
| `/autoresearch clear` | Stop and close the project. Keep files and history. No flags, reset or cleanup. |

Keep chatting while research runs. Ask Main for status, give additional guidance, or explicitly revise the question. A question about a possible explanation is not an instruction to run an experiment. Main can ask for a consequential clarification before handing off.

Main can bring up a surprising observation or a change of direction without waiting for you to ask. These are provisional, not approved conclusions. Main considers recent findings together in a side request using the current conversation and model, which counts toward session spend even when it decides to stay quiet. Routine activity stays on the dashboard.

Research assumes personal use unless you specify otherwise. Agents should reuse standing permissions within their scope and identify the source of any compliance restriction. An earlier agent's precaution does not make an authorized cloud workflow local-only. If a permission is genuinely unclear, independent authorized work can continue.

The line above the editor shows the current objective, progress and latest review. **Ctrl+X** expands it; **Ctrl+Shift+X** opens the history. Closing the history with **q** or **Esc** does not stop research. Interrupting the foreground turn does not cancel the project.

## Decisions and review

Each Leader is a fresh child of the root session. It can read evidence and propose independent groups of studies. A group can wake a new Leader on any settlement or only after all members settle. A researcher can also signal a decision-changing finding with evidence while continuing to work. Failed or cancelled work is not a negative scientific result.

Planning decisions can cite the original question, guidance and earlier decisions. A final claim needs evidence, not just a plan. An invalid proposal does not cancel studies or advance the decision cursor. A fresh Leader can correct it once; a failed review can likewise be retried once, never treated as acceptance. If the correction fails, other work continues. With nothing left to wait for, the project pauses with the reason. Session limits still apply.

The Leader inherits the current model. Researchers and independent hypothesis generators use `@task`; a separate Reviewer uses `@advisor`. Explicit `task.agentModelOverrides` take priority. Research shares ordinary task concurrency, model authorization, runtime limits and session cost limits. Those limits do not meter external services.

A study can test competing predictions or run an **open survey** without predicting the outcome. For example, ask for the full response curve across a range rather than a pass/fail test at two points. Surveys specify coverage, cost limits and comparable measurements. Researchers record missing points and unexpected patterns along with the results. A peak found by scanning is a lead, not independent confirmation.

Unexpected observations with supporting evidence travel with the project until the Leader pursues them, defers them with a reopening condition or closes them with a reason. The Leader can also pick up unmarked findings from earlier reports and track independent proposals as ideas, not evidence. Deferred leads remain visible to later Leaders. An unknown, duplicate or unexplained lead is skipped without discarding the other leads or assignments. Reviewers challenge premature abandonment as well as unnecessary delay and overclaiming.

After three rounds without supported progress, the Leader must prioritize a bounded survey, comparison or build, try an independent route or identify the blocker. Newly measured coverage, a negative finding, counterexample, demonstrated measurement limit or replication can count. Plans and restatements cannot. Waiting for a running experiment does not require cancelling it.

Each decision tracks two questions separately: **what did we learn**, and **what can the user do differently now**? The expanded dashboard shows the current baseline, the next acceptance gap and the latest evidence-backed change. History records the value of a survey or the choices that different outcomes would lead to. Dropping an exploratory approach does not earn a delivery milestone. Building or verifying a usable artifact can move the goal forward even without new knowledge. A builder's own check is not independent approval.

Three supported knowledge changes without a delivery change trigger an early direction check. The Leader and Reviewer weigh new coverage, information gain and potential upside against cost, even when there is no immediate delivery decision. This check does not force training, stop the project or impose a quota on confirmation. Older decisions without delivery assessments remain unscored.

After eight decisions that consume completed, evidence-bearing Researcher reports without a new Hypothesizer, the next eligible dispatch also queues an independent proposal behind the requested studies. It uses the existing task limits and does not duplicate an active Hypothesizer. Proposals do not themselves count toward the interval.

An independent direction check is due after five decisions that consumed new reports. The Leader can ask earlier. A final conclusion requires a fresh review of that exact claim. A qualified, insufficient or rejected assessment is an objection, not acceptance. The project can end unresolved, preserving negative findings and disagreements. Review is not a guarantee that a model's judgment is correct.

Leader history is capped at 16 KiB, and Researcher and Hypothesizer history at 12 KiB each. Current assignments, predictions and write scopes are separate from those budgets. Required overflow links lead to the full constraints or dependencies, not a second model's paraphrase. The evidence trail links back to earlier observations and source locations without the other agents' interpretations. These limits cover the initial brief, not later tool reads or total spend.

Each review starts with a compact brief of new evidence, relevant constraints, active work and references to previous objections. History in the brief is capped at 12 KiB. A claim review also receives the exact proposed answer in full. Reviewers can follow the linked window index to earlier or omitted records. Tool reads and the claim itself are separate from that history budget.

## Ownership and records

The current session journal branch owns the project. Switching away or closing the root stops its work. Returning shows unfinished work paused; starting another session in the same directory does not adopt it. Completed projects retain their disposition. A context clear stops the project too.

The history links to readable `local://research/<project>/<entry>.md` records and child `history://<id>` transcripts. The journal is authoritative. External evidence and generated files are separate; missing source material cannot be reconstructed from a citation alone. Legacy benchmark databases are not opened, migrated or deleted.

Researchers share the current directory. Assignments designate individual writers, not isolated worktrees or a security sandbox. There is no automatic commit, merge, reset or rollback. Stopping OMP jobs cannot guarantee termination of independent services launched outside OMP. Use explicit authorization for destructive actions or extra paid work.
